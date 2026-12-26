import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as pause } from 'node:timers/promises';
import type { ClaudeDesktopState, ClaudePermissionRequest, ClaudeRunState } from '../../../shared/claude.js';
import { openLocalFile } from '../../file-access.js';
import { desktopEcho, desktopTextFrame, type DesktopText } from './desktop-inbox.js';
import { readClaudeHistory, type HistorySession } from './history.js';
import { readSessionProcesses, type SessionProcesses } from './session-processes.js';
import { ClaudeError, fail, parseId, promptText, readJson, record, samePath, uuid, writeJson } from './state.js';

type Row = Record<string, unknown>;
interface Marker {
  sessionId: string; pid: number; pidDomain: string; procStart: string;
  entrypoint: string; cwd: string; messagingSocketPath: string; status: string;
}
interface Target { marker: Marker; pid: number; binding: string; session: HistorySession }
interface Control {
  ready(): Promise<boolean>;
  rebind(marker: Marker): Promise<void>;
  approvals(turn: string): Promise<ClaudePermissionRequest[]>;
  respond(body: Row): Promise<void>;
  interrupt(deliver: (text: string) => Promise<void>, verify: () => Promise<boolean>): Promise<void>;
  close(): Promise<void>;
}
interface Helpers {
  readMarker(file: string, uid: number, privateDir: boolean, extra: boolean): Promise<Marker>;
  classifyDesktop(marker: Marker, snapshot: SessionProcesses): { state: string; pid?: number };
  activeSend(rows: Row[], id: string, map: Map<string, DesktopText>, check: typeof desktopEcho): string | undefined;
  installControl(base: string, target: Target, production: boolean): Promise<Control>;
}
const helpersRoot = new URL('../../../../../tools/claude/', import.meta.url);
let helpers: Promise<Helpers> | undefined;
function tools(): Promise<Helpers> {
  return helpers ??= Promise.all(['desktop-presence.mjs', 'desktop-control.mjs'].map(name =>
    import(new URL(name, helpersRoot).href))).then(modules => Object.assign({}, ...modules) as Helpers);
}

async function privateDir(folder: string) {
  await fs.mkdir(folder, { recursive: true, mode: 0o700 });
  const stat = await fs.lstat(folder);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) || await fs.realpath(folder) !== folder)
    return fail(409, 'desktop_data_unsafe', '桌面直连的本机数据目录不可用。');
  return folder;
}

/** An exited Desktop may leave a second record for the same session. Discard
 * only a proven dead process with a missing inbox; never choose by age or status. */
export async function uniqueDesktopWriter<T extends { entrypoint: string; messagingSocketPath: string }>(
  candidates: T[], classify: (marker: T) => { state: string; pid?: number },
  missing: (socket: string) => Promise<boolean>,
): Promise<{ marker: T; pid: number } | undefined> {
  let live: { marker: T; pid: number } | undefined;
  for (const marker of candidates) {
    if (marker.entrypoint !== 'claude-desktop' || !marker.messagingSocketPath) return;
    const match = classify(marker);
    if (match.state === 'noMatch' && await missing(marker.messagingSocketPath)) continue;
    if (live || match.state !== 'desktopObserved' || !match.pid) return;
    live = { marker, pid: match.pid };
  }
  return live;
}

export async function findDesktop(claudeHome: string, session: HistorySession): Promise<Target | undefined> {
  if (process.platform !== 'linux' || !session.transcriptRoot || !uuid.test(session.id)) return;
  const dir = path.join(claudeHome, 'sessions'), uid = process.getuid!();
  const stat = await fs.lstat(dir);
  if (!stat.isDirectory() || stat.uid !== uid || stat.mode & 0o077 || await fs.realpath(dir) !== dir) return;
  const { readMarker, classifyDesktop } = await tools();
  const files = (await fs.readdir(dir)).filter(name => name.endsWith('.json'));
  if (files.length > 2048) return;
  const markers: Marker[] = [];
  for (const name of files) {
    const item = await readMarker(path.join(dir, name), uid, true, true);
    if (item.sessionId === session.id && name !== item.pid + '.json') return;
    markers.push(item);
  }
  const candidates = markers.filter(m => m.sessionId === session.id);
  if (!candidates.length) return;
  const snapshot = await readSessionProcesses();
  const match = await uniqueDesktopWriter(candidates, m => classifyDesktop(m, snapshot),
    socket => fs.lstat(socket).then(() => false, error => error.code === 'ENOENT'));
  if (!match) return;
  const { marker } = match;
  if (!samePath(marker.cwd, session.project.cwd) || await fs.realpath(marker.cwd) !== marker.cwd ||
      markers.some(m => m !== marker && m.messagingSocketPath === marker.messagingSocketPath)) return;
  const sock = await fs.lstat(marker.messagingSocketPath);
  if (!sock.isSocket() || sock.uid !== uid || sock.mode & 0o077) return;
  const binding = createHash('sha256').update(JSON.stringify([session.id, marker.pidDomain, marker.pid, marker.procStart,
    match.pid, marker.messagingSocketPath, marker.cwd, sock.ino])).digest('hex');
  return { marker, session, binding, pid: match.pid };
}

/** A receipt must be new data in the exact file inspected before dispatch. */
async function tail(source: HistorySession, since?: string[]) {
  const file = await openLocalFile(source.file);
  try {
    const s = await file.handle.stat({ bigint: true });
    const stamp = [s.dev, s.ino, s.size, s.mtimeNs].map(String);
    const start = since ? Number(since[2]) : 0;
    if (since && (since[0] !== stamp[0] || since[1] !== stamp[1] || start >= Number(s.size)))
      return { stamp, rows: [] as Row[] };
    const length = Math.min(4 * 1024 * 1024, Number(s.size) - start);
    const offset = Number(s.size) - length;
    const buf = Buffer.alloc(length);
    const { bytesRead } = await file.handle.read(buf, 0, length, offset);
    if (bytesRead !== length || buf.at(-1) !== 10) throw Error('Desktop transcript changing');
    const rows: Row[] = [];
    for (const line of buf.toString('utf8').split('\n').slice(offset > start ? 1 : 0, -1)) {
      if (!line.trim()) continue;
      const item = record(JSON.parse(line));
      if (item.sessionId === source.id && !item.isSidechain &&
          (['user', 'assistant', 'system', 'attachment'].includes(String(item.type)) ||
           since && item.type === 'queue-operation' && item.operation === 'enqueue'))
        rows.push(item);
    }
    return { stamp, rows };
  } finally { await file.close(); }
}

async function deliver(target: Target, stamp: string[], sent: DesktopText, mode?: { appendTo: string } | 'stop') {
  const frame = { ...desktopTextFrame(sent), priority: mode === 'stop' ? 'now' : 'next' };
  const helper = fileURLToPath(new URL('desktop-loopback-peer.py', helpersRoot));
  await new Promise<void>((resolve, reject) => {
    const child = execFile('/usr/bin/python3', ['-I', '-B', helper], { timeout: 5000, windowsHide: true },
      error => {
        if (error?.code === 3) reject(new ClaudeError(409, 'desktop_changed', '桌面任务刚有变化，未发送，请核对后再试。'));
        else if (error) reject(Error('Unconfirmed Desktop delivery'));
        else resolve();
      });
    child.stdin!.on('error', reject);
    child.stdin!.end(JSON.stringify({ marker: target.marker, pid: target.pid, project: target.session.project.cwd,
      log: target.session.file, stamp, frame, ...(mode && mode !== 'stop' ? mode : {}) }));
  });
}

export function desktopImages(value: unknown) {
  if (value === undefined) return [];
  const invalid = () => fail(422, 'invalid_image', '图片格式或大小不支持，请重新选择。');
  if (!Array.isArray(value) || value.length > 8) return invalid();
  let total = 0;
  return value.map(raw => {
    const { mimeType, data } = record(raw);
    if (typeof data !== 'string' || (total += data.length) > 900000) return invalid();
    const bytes = Buffer.from(data, 'base64');
    if (bytes.length <= 12 || bytes.toString('base64') !== data) return invalid();
    const head = bytes.subarray(0, 12).toString('hex');
    const extension = mimeType === 'image/png' && head.startsWith('89504e470d0a1a0a') ? 'png' :
      mimeType === 'image/jpeg' && head.startsWith('ffd8ff') ? 'jpg' :
        mimeType === 'image/webp' && /^52494646........57454250$/.test(head) ? 'webp' : invalid();
    return { bytes, extension };
  });
}

interface Saved extends DesktopText { caption: string; queuedFor?: { binding: string; turn: string } }

// A real PermissionRequest or question may reach the hook before Desktop
// updates its busy marker. Never infer a request from a tool_use record alone.
async function activeRequests(control: Control, turn: string, status: string) {
  if (status !== 'waiting' && status !== 'busy') return [];
  const requests = await control.approvals(turn);
  return status === 'waiting' ? requests :
    requests.filter(r => r.toolName === 'AskUserQuestion' || (r.toolName === 'Bash' && r.toolUseId));
}

export function desktopAnswers(request: ClaudePermissionRequest, input: unknown) {
  const questions = request.questions;
  const answers = record(input);
  const text = (s: unknown) => typeof s === 'string' && s.trim() && !s.includes('\0') && s.length <= 4000;
  if (request.toolName !== 'AskUserQuestion' || !request.toolUseId || !questions?.length ||
      Object.keys(answers).length !== questions.length || JSON.stringify(answers).length > 32768 ||
      !questions.every(q => {
        if (!Object.hasOwn(answers, q.question)) return false;
        const value = answers[q.question];
        return text(value) || (q.multiSelect === true && Array.isArray(value) && value.length > 0 &&
          value.length <= 32 && value.every(text));
      })) return fail(422, 'answer_required', '请回答当前的全部问题后再提交。');
  return answers;
}

export function questionReceived(rows: Row[], id: string, toolUseId: string) {
  return rows.some(row => {
    if (row.type !== 'user' || row.entrypoint !== 'claude-desktop' || row.sessionId !== id ||
        row.isSidechain || row.agent_id || row.teamName || row.parent_tool_use_id != null) return false;
    const content = record(row.message).content;
    return Array.isArray(content) && content.some(value => {
      const block = record(value);
      return block.type === 'tool_result' && block.tool_use_id === toolUseId && !block.is_error;
    });
  });
}

export function desktopSendMode(status: string, appendTo: unknown, active?: string) {
  if (appendTo === undefined && status === 'idle') return;
  if (status === 'busy' && active && uuid.test(active) && active === appendTo) return { appendTo: active };
  return fail(409, 'desktop_busy', status === 'waiting' ? '请先处理桌面审批，草稿已保留。' :
    '桌面任务已变化，未发送。请核对当前任务后再试。');
}
export class DesktopBridge {
  private attached = new Map<string, { binding: string; control: Control }>();
  private unavailable = new Map<string, string>();
  private inflight = new Set<string>();
  private closed = false;
  constructor(private readonly dataDir: string) {}
  private directory(id: string) { return path.join(this.dataDir, 'claude', 'desktop', parseId(id)); }
  private preference(id: string) { return path.join(this.directory(id), 'controls.json'); }

  private async policy(id: string, binding: string): Promise<NonNullable<ClaudeDesktopState['controlPolicy']>> {
    if (this.unavailable.get(id) === binding) return 'unavailable';
    try {
      const saved = record(await readJson(this.preference(id), 1024));
      return saved.enabled === true ? 'auto' : 'disabled';
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'auto' : 'disabled';
    }
  }

  private async attach(api: Helpers, target: Target, automatic: boolean) {
    const { binding, session: { id } } = target;
    const slot = this.attached.get(id);
    if (slot?.binding === binding) return;
    if (automatic && await this.policy(id, binding) !== 'auto') return;
    if (slot) await this.detach(id);
    const folder = await privateDir(this.directory(id));
    let control: Control;
    try {
      const base = await fs.mkdtemp(path.join(folder, 'lease-'));
      control = await api.installControl(base, target, true);
    } catch {
      this.unavailable.set(id, binding);
      // Installing optional controls must never lose a normal direct message.
      if (automatic) return;
      return fail(409, 'desktop_controls_unavailable', '项目已有本地配置或不可写，已保留原文件。仍可直连发送消息。');
    }
    try {
      if (!automatic) await writeJson(this.preference(id), { enabled: true });
      if (this.closed) return fail(409, 'desktop_changed', '桌面连接已结束。');
      this.unavailable.delete(id);
      this.attached.set(id, { binding, control });
    } catch (error) {
      await control.close();
      throw error;
    }
  }
  async sends(id: string): Promise<Saved[]> {
    try {
      const entries = await readJson(path.join(this.directory(id), 'sent.json'), 5 * 1024 * 1024);
      return Array.isArray(entries) ? entries.filter(v => v?.sender === 'AgentRelay' && v.sessionId === id &&
        typeof v.text === 'string' && typeof v.caption === 'string' && uuid.test(v.messageId)) : [];
    } catch { return []; }
  }
  private async detach(id: string) {
    const slot = this.attached.get(id);
    this.attached.delete(id);
    await slot?.control.close();
  }
  async close() {
    this.closed = true;
    await Promise.allSettled([...this.attached.keys()].map(id => this.detach(id)));
  }

  async describe(home: string, source: HistorySession, sent: Saved[]): Promise<ClaudeDesktopState | undefined> {
    const target = await findDesktop(home, source).catch(() => undefined);
    if (!target) return;
    const { binding, marker } = target;
    const slot = this.attached.get(source.id);
    if (slot && slot.binding !== binding && !this.inflight.has(source.id)) {
      this.inflight.add(source.id);
      try { await slot.control.rebind(marker); slot.binding = binding; }
      catch { await this.detach(source.id); }
      finally { this.inflight.delete(source.id); }
    }
    const controller = slot?.binding === binding ? slot.control : undefined;
    const ready = await controller?.ready().catch(() => false);
    const { rows } = await tail(source);
    const index = new Map(sent.map(item => [item.messageId, item]));
    const active = marker.status !== 'idle' ? (await tools()).activeSend(rows, source.id, index, desktopEcho) : undefined;
    const turn = ready ? active : undefined;
    const requests = turn ? await activeRequests(controller!, turn, marker.status) : [];
    const status: ClaudeRunState = marker.status === 'idle' ? 'idle' :
      marker.status === 'waiting' || requests.length ? 'waiting' : 'running';
    const appendTo = marker.status === 'busy' && !requests.length ? active : undefined;
    const pending = active ? sent.filter(s => s.queuedFor?.binding === binding && s.queuedFor.turn === active) : [];
    const delivered = pending.length ? new Set(rows.map(row => desktopEcho(row, source.id, index)?.messageId)) : undefined;
    const queuedAppends = pending.filter(s => !delivered?.has(s.messageId)).map(s => ({ id: s.messageId, text: s.caption }));
    const model = record([...rows].reverse().find(row => row.type === 'assistant')?.message).model;
    return { binding, status, requests, controls: !controller ? 'off' : ready ? 'ready' : 'loading',
      controlPolicy: controller ? 'auto' : await this.policy(source.id, binding),
      ...(appendTo ? { appendTo } : {}), ...(queuedAppends.length ? { queuedAppends } : {}),
      ...(turn && (status === 'running' || requests.length) ? { turn, source: index.has(turn) ? 'mobile' : 'desktop' } : {}),
      ...(typeof model === 'string' && /^claude-[\w.-]+$/.test(model) ? { model } : {}) };
  }

  async operate(home: string, source: HistorySession, kind: 'send' | 'desktop' | 'respond' | 'stop', body: Row) {
    const id = source.id, opId = parseId(body.opId);
    if (this.closed || this.inflight.has(id)) return fail(409, 'desktop_busy', '这条桌面会话正在处理另一项操作。');
    this.inflight.add(id);
    try {
      // Re-open with native provenance, even for a cached catalog entry.
      await readClaudeHistory(source, { limit: 1 });
      const target = await findDesktop(home, source).catch(() => undefined);
      if (!target || target.binding !== body.desktopBinding) return fail(409, 'desktop_changed', '原会话已退出或重新打开，请刷新。未改用 CLI。');
      const { binding, marker } = target;
      const api = await tools();
      const slot = this.attached.get(id);
      if (kind === 'desktop') {
        if (typeof body.enabled !== 'boolean' || marker.status !== 'idle') return fail(409, 'desktop_busy', '请等桌面空闲后再修改接入。');
        if (body.enabled) await this.attach(api, target, false);
        else {
          await privateDir(this.directory(id));
          await writeJson(this.preference(id), { enabled: false });
          this.unavailable.delete(id);
          await this.detach(id);
        }
        return id;
      }
      const sent = await this.sends(id);
      if (kind === 'send') {
        if (body.appendTo === undefined || marker.status !== 'busy') desktopSendMode(marker.status, body.appendTo);
        const files = desktopImages(body.images);
        const text = promptText(body.text);
        // A validated, explicit send is the first write. History reads, CLI
        // turns, busy appends and pending requests never install project hooks.
        if (marker.status === 'idle') await this.attach(api, target, true);
        if (this.closed) return fail(409, 'desktop_changed', '桌面连接已结束，消息未发送。');
        const names: string[] = [];
        const folder = await privateDir(this.directory(id));
        if (files.length) {
          const media = await privateDir(path.join(folder, 'images'));
          for (const file of files) {
            const name = path.join(media, randomUUID() + '.' + file.extension);
            await fs.writeFile(name, file.bytes, { flag: 'wx', mode: 0o600 });
            names.push(name);
          }
        }
        const item: Saved = { sender: 'AgentRelay', sessionId: id, messageId: opId,
          text: names.length ? text + '\n\n手机附图（请按当前会话权限读取）：\n' + names.join('\n') : text,
          caption: (files.length ? '［图片 × ' + files.length + '］ ' : '') + text };
        const recent = [...sent.slice(-199), item];
        let size = 0;
        for (let i = recent.length - 1; i >= 0; i--) {
          size += Buffer.byteLength(JSON.stringify(recent[i])) + 1;
          if (size > 4 * 1024 * 1024) { recent.splice(0, i + 1); break; }
        }
        await writeJson(path.join(folder, 'sent.json'), recent);
        const { stamp, rows } = await tail(source);
        const active = marker.status === 'busy' ?
          api.activeSend(rows, id, new Map(sent.map(s => [s.messageId, s])), desktopEcho) : undefined;
        const mode = desktopSendMode(marker.status, body.appendTo, active);
        if (mode && slot?.binding === binding && (await activeRequests(slot.control, mode.appendTo, marker.status)).length)
          return fail(409, 'desktop_busy', '请先回答桌面问题，草稿已保留。');
        await deliver(target, stamp, item, mode);
        const index = new Map([[opId, item]]);
        for (let i = 0; i < 20; i++) {
          await pause(180);
          const now = await tail(source, stamp).catch(() => undefined);
          if (now?.rows.some(r => desktopEcho(r, id, index))) return id;
          // An enqueue is provisional. Keep it separate from the authenticated
          // message-id echo, which may come much later during a long reply.
          if (mode && now?.rows.some(r => r.type === 'queue-operation' && r.content === item.text)) {
            item.queuedFor = { binding, turn: mode.appendTo };
            await writeJson(path.join(folder, 'sent.json'), recent);
            return id;
          }
        }
        throw Error('Missing native desktop receipt');
      }
      const current = await tail(source);
      const turn = api.activeSend(current.rows, id, new Map(sent.map(item => [item.messageId, item])), desktopEcho);
      if (!turn || turn !== body.desktopTurn || slot?.binding !== binding || !await slot.control.ready())
        return fail(409, 'desktop_changed', '任务或审批请求已经变化，请刷新原会话。');
      const requests = await activeRequests(slot.control, turn, marker.status);
      if (marker.status === 'waiting' || requests.length || kind === 'respond') {
        if (requests.length !== 1 || (kind === 'respond' && (requests[0]?.id !== body.requestId || typeof body.allow !== 'boolean')))
          return fail(409, 'request_expired', '此请求已结束或需要在桌面处理。');
        const request = requests[0]!;
        const question = request.toolName === 'AskUserQuestion';
        const answering = question && kind === 'respond' && body.allow === true;
        if (!answering && body.answers !== undefined)
          return fail(422, 'invalid_response', '这项操作不能附带问题答案。');
        await slot.control.respond({ action: kind, turn, requestId: body.requestId, allow: body.allow,
          ...(question ? { toolUseId: request.toolUseId } : {}),
          ...(answering ? { answers: desktopAnswers(request, body.answers) } : {}) });
        if (answering) {
          // The hook taking an answer and Desktop consuming it are different events.
          // An unresolved delivery remains unknown; never retry the user's selection.
          for (let attempt = 0; attempt < 20; attempt++) {
            const fresh = await tail(source, current.stamp).catch(() => undefined);
            if (fresh && questionReceived(fresh.rows, id, request.toolUseId!)) return id;
            await pause(150);
          }
          throw Error('Unconfirmed Desktop answer');
        }
      } else if (kind === 'stop' && marker.status === 'busy') {
        await slot.control.interrupt(text => deliver(target, current.stamp,
          { sender: 'AgentRelay', sessionId: id, messageId: opId, text }, 'stop'), async () => {
          const { rows } = await tail(source);
          const at = rows.findIndex(r => record(r.origin).kind === 'peer' && record(r.origin).msg_id === opId);
          return at >= 0 && rows.slice(at + 1).some(r => r.type === 'system' && r.preventContinuation === true &&
            record(record(r.promptSubmitEnding).ending).kind === 'stopped_by_hook');
        });
      } else return fail(409, 'not_running', '桌面任务已结束或状态发生变化。');
      return id;
    } finally { this.inflight.delete(id); }
  }
}
