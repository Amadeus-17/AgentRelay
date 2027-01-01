import { isCollabMuted } from '../../collab-mute.js';
import { efforts, modelId } from '../../model-catalog.js';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { record, uuid } from '../antigravity/state.js';
import type { Session } from './discovery.js';
import { ClaudeError } from './history.js';

const findBinary = 'BIN=$(find "$HOME/.config/Claude/claude-code" -maxdepth 3 -type f -name claude 2>/dev/null | sort -V | tail -n 1); [ -n "$BIN" ] || BIN=$(command -v claude); ';
const desktop = "D=$(ls /tmp/.X11-unix/ 2>/dev/null | grep -E '^X[0-9]+$' | sort -V | tail -n 1 | sed 's/^X/:/'); " +
  '[ -n "$D" ] && DISPLAY="$D" DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1000/bus /usr/bin/claude-desktop "claude://resume?session=$1" >/dev/null 2>&1 &';

export type Completion = {
  revision: string; completedAt: string; status: 'completed' | 'failed' | 'stopped';
  deniedTools?: string[];
};
export type ClaudeServerRequest = {
  requestId: string;
  method: string;
  params: Record<string, unknown>;
};
type PendingControlRequest = {
  requestId: string;
  toolName: string;
  input: Record<string, unknown>;
  summary: string;
  serverRequest: ClaudeServerRequest;
};
export const permissionModes = ['default', 'acceptEdits', 'plan'] as const;
type PermissionMode = typeof permissionModes[number];
type PermissionPolicy = { permissionMode: PermissionMode; permissionLocked: boolean };
const blockedTools = ['Bash', 'Edit', 'Write', 'NotebookEdit'];

export function claudeLocked(session: Session) {
  return session.permissionLocked === true || (session.permissionLocked === undefined && !!session.collabMuted) ||
    isCollabMuted({ provider: 'claude', id: session.id, title: session.title });
}

function permissionPolicy(session: Session, mode: unknown, createId?: string, text?: string): PermissionPolicy {
  if (mode !== undefined && !permissionModes.some(value => value === mode)) {
    throw new ClaudeError(400, 'invalid_permission_mode', '不支持此 Claude 权限模式。');
  }
  const permissionLocked = createId
    ? isCollabMuted({ provider: 'claude', id: createId, title: text?.slice(0, 100) })
    : claudeLocked(session);
  if (permissionLocked && mode !== undefined && mode !== 'plan') {
    throw new ClaudeError(403, 'permission_locked', '协作会话仅允许只读规划。');
  }
  return { permissionLocked, permissionMode: permissionLocked ? 'plan' : (mode as PermissionMode | undefined) ?? 'default' };
}

type Options = { permissionMode?: unknown; model?: unknown; effort?: unknown; expectedRunId?: unknown; opId?: unknown };
type Admission = PermissionPolicy & {
  status: 'running' | 'waiting'; runId: string; startedAt: string;
  requests?: ClaudeServerRequest[];
  pendingApprovals?: Array<{ id: string; summary?: string }>;
  waitingDetail?: string;
};
type Outcome = 'alive' | 'exited';
type Signal = 'INT' | 'TERM' | 'KILL' | 'CHECK';
type Run = PermissionPolicy & {
  status: 'running'; runId: string; startedAt: string;
  distro: string; wslUser: string; nonce: string; linuxPid: number | null;
  stopped: boolean; superseded: boolean; exited: Promise<void>;
  pendingRequests: Map<string, PendingControlRequest>;
  writeControlResponse(requestId: string, payload: Record<string, unknown>): void;
  publishState(): void;
  terminate(): Promise<Outcome>;
};

function clipText(value: unknown, max = 2048): string {
  if (typeof value !== 'string') return '';
  const trimmed = value.replace(/\0/g, '').trim();
  return trimmed.length > max ? trimmed.slice(0, max - 1) + '…' : trimmed;
}

function projectClaudeControlRequest(conversationId: string, requestId: string, req: Record<string, unknown>): PendingControlRequest | null {
  if (req.subtype !== 'can_use_tool') return null;
  const toolName = clipText(req.tool_name, 160);
  if (!toolName) return null;
  const input = record(req.input);
  const reason = clipText(req.decision_reason, 1024) || clipText(req.title, 512);
  const baseParams = { threadId: conversationId, turnId: conversationId };

  if (toolName === 'Bash') {
    const command = clipText(input.command, 32767) || JSON.stringify(input).slice(0, 2048);
    const description = clipText(input.description, 512) || reason || 'Claude 请求执行终端命令。';
    return {
      requestId, toolName, input,
      summary: `Bash: ${command.replace(/\s+/g, ' ').slice(0, 120)}`,
      serverRequest: {
        requestId,
        method: 'item/commandExecution/requestApproval',
        params: { ...baseParams, command, reason: description, availableDecisions: ['decline', 'accept'] },
      },
    };
  }

  if (toolName === 'Edit' || toolName === 'Write' || toolName === 'NotebookEdit') {
    const filePath = clipText(input.file_path ?? input.notebook_path, 4096) || clipText(req.blocked_path, 4096);
    const desc = reason || `Claude 请求使用 ${toolName} 修改文件。`;
    return {
      requestId, toolName, input,
      summary: `${toolName}: ${filePath || '文件修改'}`,
      serverRequest: {
        requestId,
        method: 'item/fileChange/requestApproval',
        params: { ...baseParams, ...(filePath ? { grantRoot: filePath } : {}), reason: desc, availableDecisions: ['decline', 'accept'] },
      },
    };
  }

  if (toolName === 'AskUserQuestion') {
    const rawQuestions = Array.isArray(input.questions) ? input.questions.map(record) : [];
    const questions = rawQuestions.flatMap((item, index) => {
      const question = clipText(item.question, 4096);
      if (!question) return [];
      const header = clipText(item.header, 256);
      const options = (Array.isArray(item.options) ? item.options.map(record) : []).flatMap(opt => {
        const label = clipText(opt.label, 512);
        if (!label) return [];
        const description = clipText(opt.description, 1024);
        return [{ label, ...(description ? { description } : {}) }];
      });
      return [{ id: `q-${index}`, header, question, isOther: true, isMultiSelect: item.multiSelect === true, options }];
    });
    if (questions.length) {
      return {
        requestId, toolName, input,
        summary: `提问：${questions[0]!.question.slice(0, 120)}`,
        serverRequest: {
          requestId,
          method: 'item/tool/requestUserInput',
          params: { ...baseParams, canCancel: true, questions },
        },
      };
    }
  }

  const isPlan = toolName === 'ExitPlanMode';
  const target = isPlan
    ? clipText(input.plan, 4096) || '确认退出计划模式并开始执行。'
    : clipText(input.url, 2048) || clipText(req.blocked_path, 2048) || JSON.stringify(input, null, 2).slice(0, 2048);
  const title = isPlan ? '确认实施计划并继续？' : `允许 Claude 调用 ${toolName}？`;
  return {
    requestId, toolName, input,
    summary: isPlan ? '等待确认实施计划（ExitPlanMode）' : `${toolName}: ${target.replace(/\s+/g, ' ').slice(0, 120)}`,
    serverRequest: {
      requestId,
      method: 'item/permissions/requestApproval',
      params: {
        ...baseParams,
        permissionKind: 'confirm',
        permissionTitle: title,
        permissions: { action: toolName, target },
        reason: reason || (isPlan ? 'Claude 已完成规划，请确认是否按此计划执行。' : `Claude 请求调用工具 ${toolName}。`),
        availableDecisions: ['decline', 'accept'],
      },
    },
  };
}

function buildClaudePermissionResponse(pending: PendingControlRequest, result: unknown): Record<string, unknown> {
  const fields = record(result);
  if (pending.serverRequest.method === 'item/tool/requestUserInput') {
    if (fields.cancelled === true) {
      return { behavior: 'deny', message: 'User cancelled the question on mobile.' };
    }
    const rawQuestions = Array.isArray(pending.input.questions) ? pending.input.questions.map(record) : [];
    const provided = record(fields.answers);
    const mapped: Record<string, string> = {};
    for (const [index, q] of rawQuestions.entries()) {
      const qText = typeof q.question === 'string' ? q.question : '';
      const entry = record(provided[`q-${index}`]);
      const list = Array.isArray(entry.answers) ? entry.answers.filter((v): v is string => typeof v === 'string' && Boolean(v.trim())) : [];
      if (qText && list.length) mapped[qText] = list.join(', ');
    }
    if (!Object.keys(mapped).length) {
      throw new ClaudeError(400, 'invalid_response', '请先填写问题回答。');
    }
    return { behavior: 'allow', updatedInput: { ...pending.input, answers: mapped } };
  }
  const decision = fields.decision;
  if (decision !== 'accept' && decision !== 'decline' && decision !== 'cancel') {
    throw new ClaudeError(400, 'invalid_response', '审批决定无效。');
  }
  if (decision === 'accept') {
    return { behavior: 'allow', updatedInput: pending.input };
  }
  return { behavior: 'deny', message: 'User declined permission on mobile.' };
}

function deniedToolNames(response: unknown): string[] | undefined {
  const denials = record(response).permission_denials;
  if (!Array.isArray(denials) || !denials.length) return;
  const names = [...new Set(denials.map(item => clipText(record(item).tool_name, 128)).filter(Boolean))];
  return names.length ? names : undefined;
}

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

function snapshot(run: Pick<Run, 'runId' | 'startedAt'> & PermissionPolicy & { pendingRequests?: Map<string, PendingControlRequest> }): Admission {
  const policy = { permissionMode: run.permissionMode, permissionLocked: run.permissionLocked };
  const pending = run.pendingRequests ? [...run.pendingRequests.values()] : [];
  if (pending.length) {
    const waitingDetail = pending[0]?.summary;
    return {
      ...policy, status: 'waiting',
      runId: run.runId,
      startedAt: run.startedAt,
      requests: pending.map(item => item.serverRequest),
      pendingApprovals: pending.map(item => ({ id: item.requestId, summary: item.summary })),
      ...(waitingDetail ? { waitingDetail } : {}),
    };
  }
  return { ...policy, status: 'running', runId: run.runId, startedAt: run.startedAt };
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

  respond(id: string, requestId: unknown, result: unknown) {
    if (typeof requestId !== 'string' || !requestId.trim() || requestId.length > 256 || requestId.includes('\0')) {
      throw new ClaudeError(400, 'invalid_request_id', '审批请求标识无效。');
    }
    const run = this.active.get(id);
    if (!run) throw new ClaudeError(409, 'idle', '当前 Claude 会话已结束，无需再审批。');
    const pending = run.pendingRequests.get(requestId);
    if (!pending) throw new ClaudeError(409, 'request_not_found', '该审批请求已处理或已失效。');
    const payload = buildClaudePermissionResponse(pending, result);
    run.pendingRequests.delete(requestId);
    run.writeControlResponse(requestId, payload);
    run.publishState();
    return snapshot(run);
  }

  async admitSend(session: Session, text: unknown, options: Options = {}) {
    validate(text, options);
    const { model, effort } = options;
    const policy = permissionPolicy(session, options.permissionMode);
    const expectedRunId = validId(options.expectedRunId);
    const opId = validId(options.opId);
    const id = session.id;
    const fingerprint = JSON.stringify({ text, model, effort, expectedRunId, permissionMode: policy.permissionMode });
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
          next = this.spawnRun(session, text, undefined, { model, effort, permissionMode: options.permissionMode }, policy);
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
    return this.spawnRun(session, text, createId, options, permissionPolicy(session, options.permissionMode, createId, text)).done;
  }

  private spawnRun(session: Session, text: string, createId: string | undefined, { model, effort, permissionMode }: Options, policy: PermissionPolicy) {
    const id = createId ?? session.id;
    const flags = [...(typeof model === 'string' ? ['--model', model] : []),
      ...(typeof effort === 'string' ? ['--effort', effort] : [])];
    if (permissionMode !== undefined || policy.permissionLocked) flags.push('--permission-mode', policy.permissionMode);
    if (policy.permissionLocked) flags.push('--disallowedTools', blockedTools.join(','));
    if (this.active.has(id)) throw new ClaudeError(409, 'busy', 'Claude 正在运行。');
    const { distro, wslUser } = session;
    const nonce = randomUUID().replace(/-/g, '');
    const args = [...wslArgs(distro, wslUser), '--cd', session.project.wslPath, '-e', 'bash', '-lc'];
    const command = findBinary + 'printf "__AR_PID__:%s:%s\\n" "$1" "$$" >&2; exec env DESKDUO_RUN_ID="$1" "$BIN" -p '
      + (createId ? '' : '--resume "$2" ')
      + '--input-format stream-json --output-format stream-json --verbose --permission-prompt-tool stdio '
      + (createId ? '"${@:2}"' : '"${@:3}"');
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
    const pendingRequests = new Map<string, PendingControlRequest>();
    const run: Run = {
      ...policy,
      status: 'running', runId: randomUUID(), startedAt: new Date().toISOString(),
      distro, wslUser, nonce, linuxPid: null, stopped: false, superseded: false, exited,
      pendingRequests,
      writeControlResponse(requestId, payload) {
        const frame = JSON.stringify({
          type: 'control_response',
          response: { subtype: 'success', request_id: requestId, response: payload },
        }) + '\n';
        try { child.stdin.write(frame, 'utf8'); } catch { /* closed */ }
      },
      publishState: () => {
        if (this.active.get(id) === run && !run.stopped && !run.superseded) {
          this.publish({ ...notification(id), conversationId: id, title, ...snapshot(run) });
        }
      },
      terminate: () => terminating ??= terminate().finally(() => { terminating = undefined; }),
    };
    let rawOutput = '';
    let stdoutBuf = '';
    let streamResult: Record<string, unknown> | undefined;
    let observedSessionId: string | undefined;
    let finish!: (code: number | null) => void;
    const done = new Promise<{ conversationId: string; result: string; is_error: boolean }>(resolve => {
      let settled = false;
      finish = (code: number | null) => {
        if (settled) return;
        settled = true;
        pendingRequests.clear();
        if (this.active.get(id) === run) this.active.delete(id);
        markExited();
        if (run.superseded) {
          resolve({ conversationId: id, is_error: true, result: '' });
          return;
        }
        let response = streamResult;
        if (!response) {
          try { response = record(JSON.parse(rawOutput)); } catch { /* incomplete output */ }
        }
        const rawSid = typeof response?.session_id === 'string' ? response.session_id : observedSessionId;
        const nativeId = typeof rawSid === 'string' && uuid.test(rawSid)
          ? rawSid.toLowerCase() : null;
        const conversationId = createId && nativeId ? nativeId : id;
        const failed = code !== 0 || !nativeId || nativeId !== conversationId || !!response?.is_error;
        const deniedTools = deniedToolNames(response);
        const completion: Completion = {
          revision: randomUUID(),
          completedAt: new Date().toISOString(),
          status: run.stopped ? 'stopped' : failed ? 'failed' : 'completed',
          ...(deniedTools ? { deniedTools } : {}),
        };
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
    const handleStreamLine = (rawLine: string) => {
      const trimmed = rawLine.trim();
      if (!trimmed.startsWith('{')) return;
      let msg: Record<string, unknown>;
      try { msg = record(JSON.parse(trimmed)); } catch { return; }
      if (typeof msg.session_id === 'string' && uuid.test(msg.session_id)) {
        observedSessionId = msg.session_id.toLowerCase();
      }
      if (msg.type === 'control_request' && typeof msg.request_id === 'string' && msg.request_id) {
        const projected = projectClaudeControlRequest(id, msg.request_id, record(msg.request));
        if (projected && run.permissionLocked &&
            (projected.toolName === 'ExitPlanMode' || blockedTools.includes(projected.toolName))) {
          run.writeControlResponse(projected.requestId, { behavior: 'deny', message: 'Read-only collaboration session.' });
          return;
        }
        if (projected) {
          pendingRequests.set(projected.requestId, projected);
          run.publishState();
        }
        return;
      }
      if (msg.type === 'control_cancel_request' && typeof msg.request_id === 'string') {
        if (pendingRequests.delete(msg.request_id)) run.publishState();
        return;
      }
      if (msg.type === 'result') {
        streamResult = msg;
        try { child.stdin.end(); } catch { /* already closed */ }
      }
    };
    child.once('error', () => { if (child.pid === undefined) onClose(null); });
    child.once('close', onClose);
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      if (rawOutput.length < 8 * 1024 * 1024) rawOutput += chunk;
      stdoutBuf += chunk;
      let nl = stdoutBuf.indexOf('\n');
      while (nl !== -1) {
        handleStreamLine(stdoutBuf.slice(0, nl));
        stdoutBuf = stdoutBuf.slice(nl + 1);
        nl = stdoutBuf.indexOf('\n');
      }
      if (stdoutBuf.length > 4 * 1024 * 1024) stdoutBuf = '';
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
    const userEnvelope = JSON.stringify({ type: 'user', message: { role: 'user', content: text } }) + '\n';
    child.stdin.write(userEnvelope, 'utf8');
    return { ...snapshot(run), done };
  }
}
