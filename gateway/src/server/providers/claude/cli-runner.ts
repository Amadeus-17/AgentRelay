import { isCollabMuted } from '../../collab-mute.js';
import { efforts, modelId } from '../../model-catalog.js';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { uuid } from '../antigravity/state.js';
import type { Session } from './discovery.js';
import { ClaudeError } from './history.js';

const findBinary = 'BIN=$(find "$HOME/.config/Claude/claude-code" -maxdepth 3 -type f -name claude 2>/dev/null | sort -V | tail -n 1); [ -n "$BIN" ] || BIN=$(command -v claude); ';
const desktop = "D=$(ls /tmp/.X11-unix/ 2>/dev/null | grep -E '^X[0-9]+$' | sort -V | tail -n 1 | sed 's/^X/:/'); " +
  '[ -n "$D" ] && DISPLAY="$D" DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1000/bus /usr/bin/claude-desktop "claude://resume?session=$1" >/dev/null 2>&1 &';

export type Completion = { revision: string; completedAt: string; status: 'completed' | 'failed' | 'stopped' };
type Options = { model?: unknown; effort?: unknown; expectedRunId?: unknown; opId?: unknown };
type Admission = { status: 'running'; runId: string; startedAt: string };
type Outcome = 'alive' | 'exited';
type Signal = 'INT' | 'TERM' | 'KILL' | 'CHECK';
type Run = Admission & {
  distro: string; wslUser: string; nonce: string; linuxPid: number | null;
  stopped: boolean; superseded: boolean; exited: Promise<void>;
  terminate(): Promise<Outcome>;
};

function validId(value: unknown) {
  if (value === undefined) return;
  if (typeof value !== 'string' || !uuid.test(value)) throw new ClaudeError(400, 'invalid_id', '轮次或操作标识无效。');
  return value;
}

function validate(text: unknown, { model, effort }: Options): asserts text is string {
  if (typeof text !== 'string' || !text.trim() || text.length > 32767 || text.includes('\0'))
    throw new ClaudeError(400, 'invalid_text', '消息为空、过长或包含无效字符。');
  if (model !== undefined && (typeof model !== 'string' || !modelId.test(model))
    || effort !== undefined && !efforts.some(value => value === effort))
    throw new ClaudeError(400, 'invalid_model', '模型或推理强度无效。');
}

function wslArgs(distro: string, user: string) {
  return ['-d', distro, ...(user ? ['-u', user] : [])];
}

// Exit zero only for a missing PID or a different owner marker.
function signalWslProcess(distro: string, user: string, pid: number, nonce: string, signal: Signal) {
  const script = String.raw`[ -d /proc/self ] || exit 2
[ -d "/proc/$1" ] || exit 0
vars=$(tr '\0' '\n' < "/proc/$1/environ" 2>/dev/null) || exit 2
grep -Fxq "DESKDUO_RUN_ID=$2" <<< "$vars"
case $? in 1) exit 0 ;; 0) ;; *) exit 2 ;; esac
[ "$3" = CHECK ] || kill -s "$3" "$1" 2>/dev/null
exit 1`;
  return new Promise<Outcome>(resolve => {
    const helper = spawn('wsl.exe', [...wslArgs(distro, user), '-e', 'bash', '-c', script, '--',
      String(pid), nonce, signal], { windowsHide: true, stdio: 'ignore', timeout: 3000 });
    helper.once('error', () => resolve('alive'));
    helper.once('close', code => resolve(code === 0 ? 'exited' : 'alive'));
  });
}

function waitFor(event: Promise<void>, ms: number) {
  return new Promise<void>(resolve => {
    const timer = setTimeout(resolve, ms);
    void event.then(() => { clearTimeout(timer); resolve(); });
  });
}

function snapshot({ runId, startedAt }: Admission): Admission {
  return { status: 'running', runId, startedAt };
}

const changed = () => new ClaudeError(409, 'state_changed', '当前运行轮次已变化，草稿已保留。');
const unconfirmed = () => new ClaudeError(409, 'stop_unconfirmed', '上一轮任务尚未确认停止，草稿已保留，请稍后重试。');
const conflict = () => new ClaudeError(409, 'operation_conflict', '这项操作已用于不同的内容或会话。');

export class ClaudeRunner {
  private active = new Map<string, Run>();
  private completed = new Map<string, Completion>();
  private locks = new Map<string, Promise<void>>();
  private admissions = new Map<string, { conversationId: string; fingerprint: string; result: Admission }>();
  private admitting = new Set<string>();

  constructor(private publish: (params: object) => void, private launch = spawn,
    private signalProcess = signalWslProcess) {}

  state(id: string) {
    const run = this.active.get(id);
    return run ? snapshot(run) : { status: 'idle' as const, completion: this.completed.get(id) };
  }

  private async locked<T>(id: string, action: () => Promise<T>) {
    const previous = this.locks.get(id);
    let release!: () => void;
    const lock = new Promise<void>(resolve => { release = resolve; });
    this.locks.set(id, lock);
    try {
      if (previous) await previous;
      return await action();
    } finally {
      release();
      if (this.locks.get(id) === lock) this.locks.delete(id);
    }
  }

  async stop(id: string, expectedRunId?: unknown) {
    validId(expectedRunId);
    await this.locked(id, async () => {
      const run = this.active.get(id);
      if (!run) throw new ClaudeError(409, 'idle', '会话已停止。');
      if (expectedRunId && expectedRunId !== run.runId) throw changed();
      if (await run.terminate() !== 'exited') throw unconfirmed();
    });
  }

  async admitSend(session: Session, text: unknown, options: Options = {}) {
    validate(text, options);
    const { model, effort } = options;
    const expectedRunId = validId(options.expectedRunId);
    const opId = validId(options.opId);
    const id = session.id;
    const fingerprint = JSON.stringify({ text, model, effort, expectedRunId });
    return this.locked(id, async () => {
      const prior = opId && this.admissions.get(opId);
      if (prior) {
        if (prior.conversationId !== id || prior.fingerprint !== fingerprint) throw conflict();
        return { ...prior.result, done: undefined };
      }
      // Another conversation can enter its own lock during termination.
      if (opId && this.admitting.has(opId)) throw conflict();
      if (opId) this.admitting.add(opId);
      try {
        const existing = this.active.get(id);
        if (existing) {
          if (!expectedRunId) throw new ClaudeError(409, 'busy', 'Claude 正在运行。');
          if (existing.runId !== expectedRunId) throw changed();
          existing.superseded = true;
          if (await existing.terminate() !== 'exited') {
            existing.superseded = false;
            throw unconfirmed();
          }
        }
        let next;
        try {
          next = this.spawnRun(session, text, undefined, { model, effort });
        } catch (error) {
          if (existing) {
            this.completed.set(id, { revision: randomUUID(), completedAt: new Date().toISOString(), status: 'failed' });
            this.publish({ conversationId: id, ...this.state(id), historyChanged: true });
          }
          throw error;
        }
        if (opId) {
          this.admissions.set(opId, { conversationId: id, fingerprint, result: snapshot(next) });
          if (this.admissions.size > 256) this.admissions.delete(this.admissions.keys().next().value!);
        }
        return next;
      } finally {
        if (opId) this.admitting.delete(opId);
      }
    });
  }

  start(session: Session, text: unknown, createId?: string, options: Options = {}) {
    validate(text, options);
    return this.spawnRun(session, text, createId, options).done;
  }

  private spawnRun(session: Session, text: string, createId: string | undefined, { model, effort }: Options) {
    const id = createId ?? session.id;
    const flags = [...(typeof model === 'string' ? ['--model', model] : []),
      ...(typeof effort === 'string' ? ['--effort', effort] : [])];
    if (this.active.has(id)) throw new ClaudeError(409, 'busy', 'Claude 正在运行。');
    const { distro, wslUser } = session;
    const nonce = randomUUID().replace(/-/g, '');
    const args = [...wslArgs(distro, wslUser), '--cd', session.project.wslPath, '-e', 'bash', '-lc'];
    const command = findBinary + 'printf "__AR_PID__:%s:%s\\n" "$1" "$$" >&2; exec env DESKDUO_RUN_ID="$1" "$BIN" -p '
      + (createId ? '' : '--resume "$2" ') + '--output-format json ' + (createId ? '"${@:2}"' : '"${@:3}"');
    const argv = [...args, command, '--', nonce, ...(createId ? [] : [id]), ...flags];
    const child = this.launch('wsl.exe', argv, { windowsHide: true });
    const title = createId ? text.slice(0, 100) : session.title;
    const notification = (conversationId: string) => isCollabMuted({ provider: 'claude', id: conversationId,
      title, claudePlanMode: !createId && session.collabMuted === true }) ? { suppressNotification: true } : {};
    let markClosed!: () => void, markReady!: () => void, markExited!: () => void;
    const closed = new Promise<void>(resolve => { markClosed = resolve; });
    const ready = new Promise<void>(resolve => { markReady = resolve; });
    const exited = new Promise<void>(resolve => { markExited = resolve; });
    let closeCode: number | null | undefined;
    let terminating: Promise<Outcome> | undefined;
    const signal = async (kind: Signal) => {
      try { return await this.signalProcess(distro, wslUser, run.linuxPid!, nonce, kind); }
      catch { return 'alive'; }
    };
    const terminate = async (): Promise<Outcome> => {
      run.stopped = true;
      if (!run.linuxPid && closeCode === undefined) await waitFor(ready, 600);
      if (run.linuxPid) {
        for (const kind of ['INT', 'TERM', 'KILL'] as const) {
          if (closeCode !== undefined || await signal(kind) === 'exited') break;
          await waitFor(closed, kind === 'KILL' ? 2000 : 4000);
        }
      }
      if (closeCode === undefined) {
        try { child.kill(); } catch { /* still require close */ }
        await waitFor(closed, 1000);
      }
      if (closeCode === undefined || (run.linuxPid && await signal('CHECK') !== 'exited')) return 'alive';
      finish(closeCode);
      return 'exited';
    };
    const run: Run = { status: 'running', runId: randomUUID(), startedAt: new Date().toISOString(),
      distro, wslUser, nonce, linuxPid: null, stopped: false, superseded: false, exited,
      terminate: () => terminating ??= terminate().finally(() => { terminating = undefined; }) };
    let output = '';
    let finish!: (code: number | null) => void;
    const done = new Promise<{ conversationId: string; result: string; is_error: boolean }>(resolve => {
      let settled = false;
      finish = (code: number | null) => {
        if (settled) return;
        settled = true;
        if (this.active.get(id) === run) this.active.delete(id);
        markExited();
        if (run.superseded) {
          resolve({ conversationId: id, is_error: true, result: '' });
          return;
        }
        let response;
        try { response = JSON.parse(output); } catch { /* incomplete output */ }
        const nativeId = typeof response?.session_id === 'string' && uuid.test(response.session_id)
          ? response.session_id.toLowerCase() : null;
        const conversationId = createId && nativeId ? nativeId : id;
        const failed = code !== 0 || !nativeId || nativeId !== conversationId || !!response?.is_error;
        const completion: Completion = { revision: randomUUID(), completedAt: new Date().toISOString(),
          status: run.stopped ? 'stopped' : failed ? 'failed' : 'completed' };
        this.completed.set(conversationId, completion);
        this.publish({ ...notification(conversationId), conversationId, previousId: createId, title, ...this.state(conversationId), historyChanged: true });
        resolve({ conversationId, is_error: failed || run.stopped,
          result: typeof response?.result === 'string' ? response.result : '' });
        if (nativeId) setImmediate(() => {
          try {
            this.launch('wsl.exe', [...args, desktop, '--', nativeId], { windowsHide: true, stdio: 'ignore' })
              .on('error', () => {}).unref();
          } catch { /* Desktop import is optional. */ }
        });
      };
    });
    this.active.set(id, run);
    const onClose = (code: number | null) => {
      if (closeCode !== undefined) return;
      closeCode = code;
      markReady();
      markClosed();
      if (!run.stopped) finish(code);
      else if (!terminating) void run.terminate();
    };
    child.once('error', () => { if (child.pid === undefined) onClose(null); });
    child.once('close', onClose);
    child.stdout.setEncoding('utf8').on('data', chunk => {
      if (output.length < 8 * 1024 * 1024) output += chunk;
    });
    const prefix = '__AR_PID__:' + nonce + ':';
    let line = '', overflow = false;
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      if (run.linuxPid) return;
      const parts = chunk.split('\n');
      for (const [index, part] of parts.entries()) {
        if (line.length + part.length > 8192) overflow = true;
        if (!overflow) line += part;
        if (index === parts.length - 1) break;
        if (!overflow && line.startsWith(prefix)) {
          const value = line.slice(prefix.length).replace(/\r$/, '');
          const pid = Number(value);
          if (/^\d+$/.test(value) && Number.isSafeInteger(pid) && pid > 1) {
            run.linuxPid = pid;
            markReady();
            return;
          }
        }
        line = '';
        overflow = false;
      }
    });
    child.stdin.on('error', () => { void run.terminate(); });
    this.publish({ ...notification(id), conversationId: id, title, ...snapshot(run) });
    child.stdin.end(text, 'utf8');
    return { ...snapshot(run), done };
  }
}
