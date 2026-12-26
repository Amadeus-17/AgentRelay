// Opt-in test backend. It accepts a single explicitly seeded scratch session.
// No app settings, desktop input simulation, CLI resume, or production state.
import { randomUUID } from 'node:crypto';
import { userInfo } from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { resolveTarget, snapshot, dispatch } from './desktop-loopback.mjs';
import { requireLab, initialPrompt } from './desktop-loopback-protocol.mjs';
import { activeSend, desktopInput, installControl } from './desktop-control.mjs';
import { readMarker } from './desktop-presence.mjs';

const { homedir: home, uid } = userInfo();
const core = name => import(pathToFileURL(path.join(process.env.AGENTRELAY_DESKTOP_LAB_BUILD,
  'server/providers/claude', name + '.js')).href);
const types = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' };
export function decodeImages(images = []) {
  requireLab(Array.isArray(images) && images.length <= 8);
  return images.map(({ mimeType, data }) => {
    requireLab(Object.hasOwn(types, mimeType) && typeof data === 'string' && data.length <= 1500000);
    const bytes = Buffer.from(data, 'base64');
    requireLab(bytes.length > 12 && bytes.toString('base64') === data);
    const head = bytes.subarray(0, 12).toString('hex');
    requireLab(mimeType === 'image/png' ? head.startsWith('89504e470d0a1a0a') :
      mimeType === 'image/jpeg' ? head.startsWith('ffd8ff') : /^52494646........57454250$/.test(head));
    return { bytes, mimeType, data };
  });
}

export function safeDecision(pending, body, cwd) {
  requireLab(pending && body.requestId === pending.id && Date.now() < Date.parse(pending.expiresAt) &&
    typeof body.allow === 'boolean');
  if (!body.allow) return { behavior: 'deny', message: '此次测试请求已拒绝，不重试。' };
  // This lab only permits its own disposable approval fixture, never a shell,
  // a user-supplied file name or a replacement input from the phone.
  requireLab(pending.toolName === 'Write' && pending.input.file_path === path.join(cwd, 'approval-test.txt') &&
    pending.input.content === 'AR-APPROVED');
  return { behavior: 'allow', updatedInput: pending.input };
}

function item(id, kind, text) { return { id, kind, text, createdAt: new Date().toISOString() }; }
const textBlocks = row => Array.isArray(row.message?.content) ?
  row.message.content.filter(p => p.type === 'text').map(p => p.text) : [row.message?.content];
function ensureScratch(rows, id, seed) {
  const first = rows.find(row => row.type === 'user' && !row.isMeta);
  requireLab(first?.entrypoint === 'claude-desktop' && first.sessionId === id && textBlocks(first).includes(initialPrompt(seed)));
  const answer = rows.find(row => row.type === 'assistant' && !row.isMeta);
  requireLab(answer?.sessionId === id && textBlocks(answer).includes('READY-' + seed));
}

export async function desktopSession(id, seed, controlDir) {
  const { parseId } = await core('state');
  const { desktopTextFrame, desktopEcho } = await core('desktop-inbox');
  const { readClaudeHistory } = await core('history');
  const target = await resolveTarget(parseId(id));
  const { session, marker, pid } = target;
  const record = path.join(home, '.claude', 'sessions', marker.pid + '.json');
  const first = await snapshot(session.file);
  ensureScratch(first.rows, id, seed);
  const same = current => current && ['pid','sessionId','procStart','pidDomain','cwd','messagingSocketPath','entrypoint']
    .every(key => current[key] === marker[key]);
  const sends = new Map(), captions = new Map(), images = new Map();
  const control = controlDir ? await installControl(controlDir, target) : undefined;
  const initialInputs = new Set(first.rows.filter(row => desktopInput(row, id)).map(row => row.uuid));
  let pending, cached, stamp = '', lastModel = '', lastSend, notice, source;
  return {
    id,
    async state() {
      const current = await readMarker(record, uid, true, true);
      requireLab(same(current));
      const info = await fs.stat(session.file, { bigint: true });
      requireLab(String(info.ino) === first.stamp[1] && String(info.dev) === first.stamp[0]);
      const key = String(info.size) + ':' + info.mtimeNs + ':' + sends.size;
      if (key !== stamp) {
        const { rows } = await snapshot(session.file);
        ensureScratch(rows, id, seed);
        lastSend = activeSend(rows, id, sends, desktopEcho);
        const echoes = new Map();
        const human = new Set(rows.filter(row => desktopInput(row, id) && !initialInputs.has(row.uuid)).map(row => row.uuid));
        if (lastSend && human.has(lastSend)) { source = 'desktop'; notice = undefined; }
        else source = lastSend ? 'mobile' : undefined;
        for (const row of rows) {
          const echo = desktopEcho(row, id, sends);
          if (echo) {
            echoes.set(row.uuid + ':text:0', echo.messageId);
            if (pending === echo.messageId) pending = undefined;
          }
          if (row.type === 'assistant' && row.sessionId === id && !row.isSidechain &&
              row.message?.model?.startsWith('claude-')) lastModel = row.message.model;
        }
        const { items } = await readClaudeHistory(session, { limit: 100 }, [...sends.values()]);
        // Display new desktop prompts, our own sends and assistant prose, without SDK metadata.
        cached = items.flatMap(entry => {
          const sendId = echoes.get(entry.id);
          if (sendId) return [{ ...entry, text: captions.get(sendId) }];
          if (entry.kind === 'user' && human.has(entry.id.split(':')[0])) return [{ ...entry, text: '电脑 · ' + entry.text }];
          if (entry.kind !== 'assistant') return [];
          return [{ ...entry, text: entry.text.replaceAll(marker.cwd, '[测试目录]') }];
        });
        stamp = key;
      }
      const controls = Boolean(control && await control.ready().catch(() => false));
      const requests = controls && current.status === 'waiting' ? await control.approvals(lastSend) : [];
      const running = controls && (current.status === 'busy' || requests.length) ? lastSend : undefined;
      const switched = controls && await control.lastSwitch();
      return { id, controls, running, source, switched, status: current.status === 'idle' ? pending ? 'confirming' : 'idle' :
        current.status === 'waiting' ? 'waiting' : 'running', model: lastModel, items: notice ? [...cached, notice] : cached, requests };
    },
    async act(body) {
      const sending = body.action === 'send';
      requireLab(!pending && (sending || (control && ['stop','respond'].includes(body.action))));
      const current = await resolveTarget(id, { allowBusy: !sending });
      requireLab(current.pid === pid && same(current.marker) && current.session.file === session.file);
      const latest = await snapshot(session.file);
      requireLab(latest.stamp.slice(0, 2).join() === first.stamp.slice(0, 2).join());
      ensureScratch(latest.rows, id, seed);
      if (!sending) {
        requireLab(body.turn && body.turn === activeSend(latest.rows, id, sends, desktopEcho) && await control.ready());
        if (current.marker.status === 'waiting') {
          await control.respond(body);
          notice = item(body.opId, 'systemNote', body.action === 'stop' ? '已拒绝本次操作并停止本轮。' :
            body.allow ? '已向桌面转交本次允许。' : '已向桌面转交本次拒绝。');
        } else {
          requireLab(body.action === 'stop' && current.marker.status === 'busy');
          await control.interrupt(async text => {
            const frame = { ...desktopTextFrame({ sessionId: id, messageId: body.opId,
              sender: 'AgentRelay-Test', text }), priority: 'now' };
            await dispatch({ marker: current.marker, pid, frame, log: session.file, stamp: latest.stamp });
          }, async () => {
            const after = await snapshot(session.file);
            const tail = after.rows.slice(latest.rows.length);
            const at = tail.findIndex(r => r.sessionId === id && r.origin?.kind === 'peer' && r.origin.msg_id === body.opId);
            return at >= 0 && !tail.slice(0, at).some(r => r.type === 'user' && r.turnOrigin) &&
              tail.slice(at + 1).some(r => r.sessionId === id && r.type === 'system' && r.preventContinuation === true &&
                r.promptSubmitEnding?.ending?.kind === 'stopped_by_hook' && r.promptSubmitEnding.ending.reason === 'AgentRelay phone stop');
          });
          notice = item(body.opId, 'systemNote', '桌面已中断本轮，未追加模型请求。');
        }
        return;
      }
      notice = undefined;
      const files = decodeImages(body.images);
      if (body.askRead) requireLab(control && files.length === 1 && files[0].mimeType === 'image/png');
      const names = [];
      for (const file of files) {
        const name = path.join(marker.cwd, 'relay-' + randomUUID().replaceAll('-', '') + '.' + types[file.mimeType]);
        await fs.writeFile(name, file.bytes, { flag: 'wx', mode: 0o600 });
        names.push(name);
      }
      if (body.askRead) await control.arm(body.opId, names[0], files[0].bytes);
      const prefix = names.length ? 'AgentRelay-Test vision test. If permitted, use Read on the attached image files only. No other tools.\n' +
        names.join('\n') + '\n' : '';
      const sent = { sender: 'AgentRelay-Test', sessionId: id, messageId: body.opId, text: prefix + body.text };
      const frame = desktopTextFrame(sent);
      pending = body.opId;
      sends.set(body.opId, sent);
      if (names.length) images.set(body.opId, names);
      captions.set(body.opId, (names.length ? '［图片 × ' + names.length + '］ ' : '') + body.text);
      await dispatch({ marker: current.marker, pid, frame, log: session.file, stamp: latest.stamp });
    },
    async close() {
      await control?.close();
      // Never delete user data. Only remove the random image copies this test created.
      const current = await readMarker(record, uid, true, true).catch(() => null);
      if (pending || !same(current) || current.status !== 'idle' || await fs.realpath(marker.cwd) !== marker.cwd) return;
      for (const name of [...images.values()].flat()) await fs.unlink(name).catch(() => {});
    },
  };
}

export async function managedSession(cwd) {
  const { ClaudeProcess } = await core('process');
  const { wslProxy, resolveWslGuard } = await core('launch-safety');
  const id = randomUUID();
  const items = [];
  let status = 'idle', model = 'claude-sonnet-5-6', client, pending, running, observed, stopped = false;
  const note = (kind, text) => items.push(item(randomUUID(), kind, text));
  const request = () => {
    const p = pending;
    if (!p) return [];
    return [{ ...p, input: { file_path: 'approval-test.txt', content: 'AR-APPROVED' } }];
  };
  const supported = ['claude-sonnet-5-6', 'claude-opus-5-6'];
  async function start() {
    if (client?.isAlive) return;
    const owner = new ClaudeProcess({
      command: await resolveWslGuard(home), cwd, sessionId: id, resume: false,
      args: ['--no-session-persistence', '--tools', 'Write', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
        '--disable-slash-commands', '--setting-sources', 'user', '--settings', '{"permissions":{"ask":["Write"]}}'],
      permissionMode: 'default', model, network: { wslHome: home, proxy: wslProxy },
      claudeHome: path.join(home, '.claude'),
      onMessage(raw) {
        if (owner !== client) return;
        if (raw.type === 'assistant') {
          if (raw.message?.model?.startsWith('claude-')) observed = raw.message.model;
          for (const text of textBlocks(raw)) if (typeof text === 'string' && text.trim()) note('assistant', text.replaceAll(cwd, '[测试目录]'));
        }
        if (raw.type === 'control_request' && raw.request?.subtype === 'can_use_tool') {
          const input = raw.request.input;
          if (pending || raw.request.tool_name !== 'Write' || input?.file_path !== path.join(cwd, 'approval-test.txt') ||
              input?.content !== 'AR-APPROVED') {
            void owner.respond(raw.request_id, { behavior: 'deny', message: '仅允许约定的合成测试，其他操作已拒绝。' }).catch(() => {});
            note('systemNote', '未匹配到约定的测试文件，已拒绝操作。');
            return;
          }
          pending = { id: raw.request_id, toolName: 'Write', input,
            createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 120000).toISOString() };
          status = 'waiting';
        }
        if (raw.type === 'control_cancel_request' && raw.request_id === pending?.id) {
          pending = undefined; status = 'running';
        }
        if (raw.type === 'result') {
          status = 'idle'; pending = undefined; running = undefined;
          if (stopped) note('systemNote', '已收到本轮结束回执。');
          else if (raw.is_error || raw.subtype !== 'success') note('systemNote', '本轮处理失败，未自动重试。');
          stopped = false;
        }
      },
      onExit() { if (client === owner) { status = 'error'; pending = undefined; running = undefined; } },
    });
    client = owner;
    await owner.start();
  }
  return {
    id,
    async state() {
      return { id, status, model, observed, running, items: items.slice(-60), requests: request(), models: supported };
    },
    async act(body) {
      if (body.action === 'respond') {
        const response = safeDecision(pending, body, cwd);
        pending = undefined; status = 'running';
        await client.respond(body.requestId, response);
        note('systemNote', body.allow ? '已允许本次测试写入' : '已拒绝本次测试写入');
      } else if (body.action === 'stop') {
        requireLab(running && body.turn === running && !stopped && client?.isAlive);
        stopped = true;
        await client.interrupt();
      } else {
        requireLab(status === 'idle' && !running);
        requireLab(body.action === 'send' || (body.action === 'model' && supported.includes(body.model)));
        await start();
        if (body.action === 'model') {
          await client.selectModel(body.model);
          model = body.model;
          note('systemNote', '下轮模型已设置，实际模型以回复为准。');
          return;
        }
        const files = decodeImages(body.images);
        running = body.opId; status = 'running';
        note('user', (files.length ? '［图片 × ' + files.length + '］ ' : '') + body.text);
        await client.send(body.text, files);
      }
    },
    async close() { await client?.close(); },
  };
}
