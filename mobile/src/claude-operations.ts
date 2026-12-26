import { writeCriticalStorage } from './mobile-storage';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CodexChannel } from './codex-channel';
import { createClaudeTransport } from './provider-actions';
import { claudeOperationMatches, claudeOperationSucceeded, claudeUuid } from './claude-contract';
import type { ClaudeOperation, ClaudeOperationKind } from '../../gateway/src/shared/claude';

export interface ClaudeGatewayError extends Error { code?: string; data?: { definite?: boolean; httpStatus?: number } }
interface Pending { opId: string; kind: ClaudeOperationKind; conversationId?: string; startedAt: number; text?: string; controlKey?: string }
const pendingKey = (origin: string, target: string, scope?: string) =>
  'agentrelay:claude-operation:' + JSON.stringify(scope ? [origin, target, scope] : [origin, target]);
function restore(key: string): Pending | undefined {
  try {
    const value = JSON.parse(localStorage.getItem(key) ?? 'null') as Partial<Pending> | null;
    if (value && typeof value.opId === 'string' && claudeUuid.test(value.opId) &&
      ['create', 'send', 'stop', 'respond', 'release', 'desktop'].includes(value.kind ?? '') && Number.isFinite(value.startedAt) &&
      (value.conversationId === undefined || typeof value.conversationId === 'string' && claudeUuid.test(value.conversationId)) &&
      (value.controlKey === undefined || typeof value.controlKey === 'string' && value.controlKey.length < 4096) &&
      (value.text === undefined || typeof value.text === 'string' && value.text.length <= 32_000)) return value as Pending;
  } catch { /* An unavailable store is handled before a new write is dispatched. */ }
}
/** Only the receipt lookup may repeat after an uncertain transport drop. */
export function useClaudeOperation(
  origin: string,
  target: string,
  connected: boolean,
  onConfirmed: (receipt: ClaudeOperation, submittedText?: string) => void,
  scope: string,
  channel?: CodexChannel,
) {
  const claudeApi = useMemo(() => createClaudeTransport(channel), [channel]);
  const key = pendingKey(origin, target, scope);
  const legacyKey = pendingKey(origin, target);
  const [legacyPending, setLegacyPending] = useState(() => Boolean(restore(legacyKey)));
  const [pending, setPending] = useState<Pending | undefined>(() => restore(key));
  const pendingRef = useRef(pending);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState('');
  const mounted = useRef(false);
  const checking = useRef(false);
  // The native receipt can beat a slow history refresh. Pin completed controls to
  // their request (or turn) even when the receipt arrived over the reconnect path.
  const settled = useRef(new Set<string>());
  const retire = useCallback((operation: Pending) => {
    if (!operation.controlKey) return;
    const keys = settled.current;
    keys.add(operation.controlKey);
    if (keys.size > 256) keys.delete(keys.values().next().value!);
  }, []);
  const callback = useRef(onConfirmed);
  callback.current = onConfirmed;
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const save = useCallback((value?: Pending, required = false) => {
    try { if (value) writeCriticalStorage(key, JSON.stringify(value)); else localStorage.removeItem(key); }
    catch { if (required) throw new Error('手机无法保存操作记录，尚未发送。请重启 App 后重试。'); }
    pendingRef.current = value;
    if (mounted.current) setPending(value);
  }, [key]);
  const receive = useCallback((receipt: ClaudeOperation, operation: Pending) => {
    if (!mounted.current || pendingRef.current?.opId !== operation.opId ||
      !claudeOperationMatches(receipt, operation.opId, operation.kind, operation.conversationId)) return false;
    if (receipt.status === 'failed') {
      if (['request_expired', 'not_running', 'stale_turn', 'already_stopping'].includes(receipt.error?.code ?? '')) {
        retire(operation);
      }
      save();
      setError(receipt.error?.message || 'Claude CLI 未能完成这次操作，请核对会话。');
      return false;
    }
    if (claudeOperationSucceeded(receipt)) {
      if (operation.kind === 'create' && !receipt.conversationId) return false;
      retire(operation);
      save(); setError(''); callback.current(receipt, operation.text); return true;
    }
    return false;
  }, [save, retire]);
  const check = useCallback(async () => {
    const operation = pendingRef.current;
    if (!connected || !operation || checking.current) return;
    checking.current = true;
    try { receive(await claudeApi.getClaudeOperation({ gateway: origin, opId: operation.opId }), operation); }
    catch { /* A missing/uncertain receipt cannot prove that the operation never happened. */ }
    finally { checking.current = false; }
  }, [claudeApi, connected, origin, receive]);
  useEffect(() => {
    if (!channel || !connected || !pending) return;
    return channel.subscribe(frame => {
      if (frame.type !== 'event' || !frame.params || typeof frame.params !== 'object') return;
      const operation = pendingRef.current;
      if (!operation) return;
      if (frame.method === 'provider/claude/operation/changed') {
        receive(frame.params as ClaudeOperation, operation);
      } else if (frame.method === 'provider/claude/conversation/changed') {
        const changedId = (frame.params as { conversationId?: unknown }).conversationId;
        if (operation.kind === 'create' || changedId === operation.conversationId) void check();
      }
    }, 'claude');
  }, [channel, check, connected, pending, receive]);
  useEffect(() => {
    if (!connected || !pending) return;
    const onVisibility = () => { if (!document.hidden) void check(); };
    document.addEventListener('visibilitychange', onVisibility);
    void check();
    const pollMs = channel?.supportsProviderRpc() ? 8000 : 3500;
    const timer = window.setInterval(() => { if (!document.hidden) void check(); }, pollMs);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.clearInterval(timer);
    };
  }, [channel, check, connected, pending]);
  const submit = useCallback(async (kind: ClaudeOperationKind, request: (opId: string) => Promise<ClaudeOperation>, conversationId?: string, text?: string, controlKey?: string) => {
    if (!connected || pendingRef.current || legacyPending || (controlKey && settled.current.has(controlKey))) return false;
    const operation: Pending = { opId: crypto.randomUUID(), kind, conversationId, text, controlKey, startedAt: Date.now() };
    save(operation, true);
    setError(''); setWorking(true);
    try {
      const receipt = await request(operation.opId);
      return receive(receipt, operation);
    } catch (failure) {
      if (mounted.current && (pendingRef.current as Pending | undefined)?.opId === operation.opId) {
        const reason = failure as ClaudeGatewayError;
        if (reason?.data?.definite === true) { save(); setError(reason.message || 'Claude CLI 拒绝了这次操作。'); }
        else {
          setError('操作结果未确认。请先核对会话，App 不会自动重发。');
          void check();
        }
      }
      return false;
    } finally { if (mounted.current) setWorking(false); }
  }, [connected, receive, save, legacyPending, check]);
  return { pending, working, error, submit, check, settled: (controlKey: string) => settled.current.has(controlKey),
    uncertain: !working && Boolean(pending || legacyPending),
    acknowledge() {
      if (working) return;
      if (legacyPending) {
        try { localStorage.removeItem(legacyKey); }
        catch { setError('无法更新旧版操作记录，请稍后再试。'); return; }
        setLegacyPending(false);
      }
      save(); setError('');
    },
    clearRouteError() { if (!pendingRef.current && !legacyPending) setError(''); },
    report(error: unknown) { setError(error instanceof Error ? error.message : '暂时无法完成操作。'); },
  };
}
