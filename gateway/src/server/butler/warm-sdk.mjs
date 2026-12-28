import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { createButlerError } from './library.mjs';

const DEFAULT_MAX_SESSIONS = 25;
const DEFAULT_MAX_AGE_MS = 10 * 60 * 1000;
const DEFAULT_MAX_RSS_BYTES = 450 * 1024 * 1024;
const DEFAULT_REQUEST_TIMEOUT_MS = 40_000;
const DEFAULT_MAX_CONSECUTIVE_FAILURES = 2;
const DEFAULT_BREAKER_COOLDOWN_MS = 5 * 60 * 1000;

const EXTRA_DISABLED_MODULES = [
  'tool-office',
  'tool-schedule',
  'tool-ask-user',
  'tool-working-directory',
  'session-log-deepseek',
  'attachment-local',
  'session-persistence-jsonl',
];

const RE_AUTH_REQUIRED = /\b(?:unauthori[sz]ed|forbidden|invalid[_ -]?api[_ -]?key|api[_ -]?key[_ -]?(?:invalid|missing|expired)|token[_ -]?expired|session[_ -]?expired|auth(?:entication|orization)?\s*(?:failed|error|required|expired|invalid|denied|missing)|not\s+logged\s+in|login\s+(?:required|expired|failed)|please\s+log\s*in|re-?authenticate|sign\s+in\s+required)\b|\b(?:http|status|code|err(?:or)?)\s*[:=]?\s*(?:401|403)\b|\b(?:401|403)\s+(?:unauthori[sz]ed|forbidden)\b/i;
const RE_QUOTA_EXCEEDED = /\b(?:quota(?:[_ -]?exceeded)?|rate[_ -]?limit(?:ed)?|too\s+many\s+requests|insufficient[_ -]?(?:balance|credits?|quota)|credit\s*(?:limit|exhausted|exceeded)|billing\s*(?:limit|hard\s*limit))\b|\b(?:http|status|code|err(?:or)?)\s*[:=]?\s*429\b|\b429\s+too\s+many\b/i;
const RE_TIMEOUT = /\b(?:timed?\s*out|etimedout|deadline[_ -]?exceeded|request\s+timeout)\b|\b(?:http|status|code)\s*[:=]?\s*504\b/i;

function classifyWarmStderr(buf, sig = null) {
  if (sig === 'SIGTERM' || sig === 'SIGKILL') return 'timeout';
  const text = Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf || '');
  if (RE_AUTH_REQUIRED.test(text)) return 'auth_required';
  if (RE_QUOTA_EXCEEDED.test(text)) return 'quota_exceeded';
  if (RE_TIMEOUT.test(text)) return 'timeout';
  return 'unavailable';
}

export function buildWarmPatchContent(baseOverlayText) {
  const extra = EXTRA_DISABLED_MODULES
    .map(id => `- id: ${id}\n  disabled: true`)
    .join('\n');
  return `${baseOverlayText.trimEnd()}\n${extra}\n`;
}

function defaultReadProcessRssBytes(pid) {
  if (!pid || typeof pid !== 'number') return 0;
  try {
    if (process.platform === 'win32') {
      const out = execFileSync(
        'tasklist',
        ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'],
        { encoding: 'utf8', windowsHide: true, timeout: 1500 },
      );
      const match = out.match(/"([\d,]+)\s*K"/i);
      if (match) return Number(match[1].replaceAll(',', '')) * 1024;
      return 0;
    }
    const out = execFileSync('ps', ['-o', 'rss=', '-p', String(pid)], { encoding: 'utf8', timeout: 1500 }).trim();
    const kb = Number(out);
    return Number.isFinite(kb) ? kb * 1024 : 0;
  } catch {
    return 0;
  }
}

/**
 * Bounded persistent warm `dsh sdk` pure-text worker.
 * - Disables `session-persistence-jsonl` and all tools (0 JSONL files on disk, <10ms dispatch).
 * - Strict 1-in-flight serialized queue.
 * - Auto-recycles at 25 sessions / 10 min / 450 MB RSS.
 * - 2-consecutive-failure circuit breaker falling back to one-shot `dsh headless`.
 * - `AGENTRELAY_BUTLER_WARM_SDK=0` kill switch & clean shutdown on close().
 */
export function createWarmSdkWorker(runtime, opts = {}) {
  const maxSessions = opts.maxSessions ?? DEFAULT_MAX_SESSIONS;
  const maxAgeMs = opts.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
  const maxRssBytes = opts.maxRssBytes ?? DEFAULT_MAX_RSS_BYTES;
  const requestTimeoutMs = opts.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const maxConsecutiveFailures = opts.maxConsecutiveFailures ?? DEFAULT_MAX_CONSECUTIVE_FAILURES;
  const breakerCooldownMs = opts.breakerCooldownMs ?? DEFAULT_BREAKER_COOLDOWN_MS;
  const getRssBytes = opts.getRssBytes ?? defaultReadProcessRssBytes;
  const oneShotFallback = opts.oneShotFallback;
  const spawnWorker = opts.spawnWorker ?? ((patchPath) => spawn(
    runtime.exe,
    ['--expose-internals', runtime.cli, 'sdk', '--patch', patchPath],
    {
      windowsHide: true,
      cwd: runtime.cwd,
      env: { ...runtime.env, DSH_PERMISSION_MODE: 'read-only', DSH_TELEMETRY_MODE: 'DISABLED' },
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  ));

  const warmPatchPath = runtime?.dir ? join(runtime.dir, 'warm.patch.yml') : '';
  let patchWritten = false;

  let worker = null; // { child, rl, readyPromise, nextRpcId, pending, activeSession, startedAt, sessionsUsed, errBuf, closed }
  let queue = Promise.resolve();
  let consecutiveFailures = 0;
  let breakerOpenUntil = 0;
  let recycledCount = 0;
  let disposed = false;

  function ensureWarmPatch() {
    if (patchWritten || !warmPatchPath || !runtime?.overlay) return warmPatchPath;
    const base = readFileSync(runtime.overlay, 'utf8');
    writeFileSync(warmPatchPath, buildWarmPatchContent(base), 'utf8');
    patchWritten = true;
    return warmPatchPath;
  }

  function killWorker(w, reason = 'recycled') {
    if (!w || w.closed) return;
    w.closed = true;
    if (worker === w) worker = null;
    try { w.rl?.close(); } catch { /* ignore */ }
    const err = createButlerError(reason === 'timeout' ? 'timeout' : 'unavailable', reason === 'timeout' ? 504 : 502);
    for (const p of w.pending.values()) p.reject(err);
    w.pending.clear();
    if (w.activeSession) {
      const active = w.activeSession;
      w.activeSession = null;
      active.reject(err);
    }
    try {
      if (w.child.stdin && !w.child.stdin.destroyed) {
        w.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: w.nextRpcId++, method: 'shutdown', params: {} }) + '\n');
        w.child.stdin.end();
      }
    } catch { /* ignore */ }
    try { w.child.kill(); } catch { /* ignore */ }
  }

  function startWorker() {
    if (worker && !worker.closed) return worker;
    const patchPath = ensureWarmPatch();
    const child = spawnWorker(patchPath);
    const w = {
      child,
      rl: createInterface({ input: child.stdout, crlfDelay: Infinity }),
      nextRpcId: 1,
      pending: new Map(),
      activeSession: null,
      startedAt: Date.now(),
      sessionsUsed: 0,
      errBuf: Buffer.alloc(0),
      closed: false,
      readyPromise: null,
    };

    const sendRpc = (method, params) => new Promise((resolve, reject) => {
      if (w.closed) {
        reject(createButlerError('unavailable', 502));
        return;
      }
      const id = w.nextRpcId++;
      w.pending.set(id, { resolve, reject });
      try {
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      } catch {
        w.pending.delete(id);
        reject(createButlerError('unavailable', 502));
      }
    });
    w.sendRpc = sendRpc;

    child.stdin.on('error', () => {
      if (!w.closed) killWorker(w, 'unavailable');
    });
    child.stderr?.on('data', chunk => {
      const next = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      w.errBuf = w.errBuf.length + next.length > 1024
        ? Buffer.concat([w.errBuf, next]).subarray(-1024)
        : Buffer.concat([w.errBuf, next]);
    });
    child.once('error', () => {
      if (!w.closed) killWorker(w, 'unavailable');
    });
    child.once('close', (_code, sig) => {
      if (w.closed) return;
      const reason = classifyWarmStderr(w.errBuf, sig);
      w.closed = true;
      if (worker === w) worker = null;
      try { w.rl.close(); } catch { /* ignore */ }
      const err = createButlerError(reason, reason === 'timeout' ? 504 : 502);
      for (const p of w.pending.values()) p.reject(err);
      w.pending.clear();
      if (w.activeSession) {
        const active = w.activeSession;
        w.activeSession = null;
        active.reject(err);
      }
    });

    w.rl.on('line', line => {
      if (w.closed) return;
      let e;
      try { e = JSON.parse(line); } catch { return; }
      // Reject unexpected server-initiated RPC requests (tools/approvals are disabled).
      if (e.method && e.id !== undefined) {
        killWorker(w, 'unavailable');
        return;
      }
      if (e.id !== undefined && w.pending.has(e.id)) {
        const p = w.pending.get(e.id);
        w.pending.delete(e.id);
        if (e.error) p.reject(createButlerError('unavailable', 502));
        else p.resolve(e.result);
        return;
      }
      if (e.method === 'session.event' && w.activeSession && e.params?.sessionId === w.activeSession.sessionId) {
        const ev = e.params.event;
        if (ev?.type === 'sandbox/mode' && ev.data?.mode !== 'read-only') {
          killWorker(w, 'unavailable');
          return;
        }
        if (ev?.type === 'assistant/message') {
          const blocks = ev.data?.message?.content;
          if (Array.isArray(blocks)) {
            w.activeSession.answer = blocks
              .filter(b => b.type === 'text' && typeof b.text === 'string')
              .map(b => b.text)
              .join('');
          }
        }
        if (ev?.type === 'turn/end') {
          w.activeSession.complete = ev.data?.reason?.kind === 'completed';
        }
      }
    });

    w.readyPromise = sendRpc('initialize', {
      cwd: runtime?.cwd || '',
      provider: 'workbuddy',
      model: 'deepseek-v4.1-flash',
      approvalRequests: false,
    });
    worker = w;
    return w;
  }

  function needsRecycle(w) {
    if (!w || w.closed) return true;
    if (w.sessionsUsed >= maxSessions) return true;
    if (Date.now() - w.startedAt >= maxAgeMs) return true;
    if (maxRssBytes > 0 && w.child?.pid) {
      const rss = getRssBytes(w.child.pid);
      if (rss > maxRssBytes) return true;
    }
    return false;
  }

  async function dispatchOnWarm(promptText, signal) {
    signal?.throwIfAborted();
    if (worker && needsRecycle(worker)) {
      recycledCount += 1;
      killWorker(worker, 'recycled');
    }
    const w = startWorker();
    await w.readyPromise;
    signal?.throwIfAborted();

    const sessionId = `session-${randomUUID()}`;
    const state = { sessionId, answer: '', complete: false, reject: () => {} };
    w.activeSession = state;

    let timerId = null;
    const onAbort = () => {
      // Caller abort terminates in-flight turn safely by recycling the warm process.
      killWorker(w, 'timeout');
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    try {
      const work = (async () => {
        await w.sendRpc('session/prompt', {
          sessionId,
          contentBlocks: [{ type: 'text', text: promptText }],
        });
        await w.sendRpc('session/wait', { sessionId });
        if (!state.complete || !state.answer) {
          throw createButlerError('unavailable', 502);
        }
        return state.answer;
      })();

      const timeoutPromise = new Promise((_, reject) => {
        state.reject = reject;
        timerId = setTimeout(() => {
          killWorker(w, 'timeout');
          reject(createButlerError('timeout', 504));
        }, requestTimeoutMs);
        timerId.unref?.();
      });

      const answer = await Promise.race([work, timeoutPromise]);
      w.sessionsUsed += 1;
      consecutiveFailures = 0;
      if (needsRecycle(w)) {
        recycledCount += 1;
        killWorker(w, 'recycled');
      }
      return answer;
    } finally {
      if (timerId) clearTimeout(timerId);
      signal?.removeEventListener('abort', onAbort);
      if (w.activeSession === state) w.activeSession = null;
    }
  }

  function isWarmEnabled() {
    if (disposed) return false;
    if (process.env.AGENTRELAY_BUTLER_WARM_SDK === '0') return false;
    if (Date.now() < breakerOpenUntil) return false;
    return true;
  }

  function run(promptText, signal) {
    if (!isWarmEnabled()) {
      if (typeof oneShotFallback === 'function') {
        return oneShotFallback(promptText, signal);
      }
      return Promise.reject(createButlerError('unavailable', 502));
    }

    const execute = async () => {
      signal?.throwIfAborted();
      if (!isWarmEnabled()) {
        if (typeof oneShotFallback === 'function') return oneShotFallback(promptText, signal);
        throw createButlerError('unavailable', 502);
      }
      try {
        return await dispatchOnWarm(promptText, signal);
      } catch (err) {
        if (signal?.aborted) throw err;
        // Auth or quota errors come from upstream account state, not worker instability.
        if (err?.code === 'auth_required' || err?.code === 'quota_exceeded') {
          throw err;
        }
        consecutiveFailures += 1;
        if (worker) killWorker(worker, 'failed');
        if (consecutiveFailures >= maxConsecutiveFailures) {
          breakerOpenUntil = Date.now() + breakerCooldownMs;
        }
        if (typeof oneShotFallback === 'function') {
          return oneShotFallback(promptText, signal);
        }
        throw err;
      }
    };

    // Strict 1-in-flight serialization queue.
    const next = queue.then(execute, execute);
    queue = next.then(() => undefined, () => undefined);
    return next;
  }

  function close() {
    disposed = true;
    if (worker) {
      killWorker(worker, 'closed');
    }
  }

  function stats() {
    return {
      active: Boolean(worker && !worker.closed),
      sessionsUsed: worker?.sessionsUsed ?? 0,
      consecutiveFailures,
      breakerOpen: Date.now() < breakerOpenUntil,
      recycledCount,
      disposed,
    };
  }

  return { run, close, stats };
}
