import { writeCriticalStorage } from './mobile-storage';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CodexChannel } from './codex-channel';
import { isValidDraftImageList, maxAntigravityImages, type DraftImage } from './codex-images';
import {
  gateway, type AntigravityControlAction, type AntigravityControlReceipt, type AntigravityControlSnapshot,
  type AntigravityGatewayError,
} from './gateway';
import { createAntigravityTransport } from './provider-actions';
import type { DeliveryObserver, DeliveryPhase, DeliveryUpdate } from './ui/types';

const controlDeliveryObservers = new Map<string, (update: DeliveryUpdate) => void>();
const controlDeliverySnapshots = new Map<string, DeliveryUpdate>();
if (typeof window !== 'undefined') {
  window.addEventListener('agentrelay-forget', () => {
    controlDeliveryObservers.clear();
    controlDeliverySnapshots.clear();
  });
}

function emitControlDelivery(
  origin: string,
  conversationId: string,
  opId: string,
  phase: DeliveryPhase,
  detail?: string,
  draftPreserved?: boolean,
): void {
  const update: DeliveryUpdate = {
    opId,
    phase,
    gateway: origin,
    agent: 'antigravity',
    threadId: conversationId,
    mode: 'idle',
    ...(detail !== undefined ? { detail } : {}),
    ...(draftPreserved !== undefined ? { draftPreserved } : {}),
    updatedAt: Date.now(),
  };
  controlDeliverySnapshots.delete(opId);
  controlDeliverySnapshots.set(opId, update);
  while (controlDeliverySnapshots.size > 64) {
    controlDeliverySnapshots.delete(controlDeliverySnapshots.keys().next().value!);
  }
  const cb = controlDeliveryObservers.get(opId);
  if (cb) {
    try { cb(update); } catch { /* observer errors must not break control flow */ }
    if (phase === 'accepted' || phase === 'failed') controlDeliveryObservers.delete(opId);
  }
}

export function getAntigravityControlDeliveryState(
  opId: string,
  origin: string,
  conversationId: string,
): DeliveryUpdate | undefined {
  const snap = controlDeliverySnapshots.get(opId);
  if (snap && snap.gateway === origin && snap.threadId === conversationId) return snap;
  const restored = restoreOperation('deskduo-antigravity-control:' + JSON.stringify([origin, conversationId]));
  if (restored?.opId === opId) {
    return {
      opId,
      phase: restored.status === 'unknown' ? 'uncertain' : 'submitting',
      gateway: origin,
      agent: 'antigravity',
      threadId: conversationId,
      mode: 'idle',
      draftPreserved: true,
      updatedAt: Date.now(),
    };
  }
  return undefined;
}

const supportedRequests = new Set([
  'item/commandExecution/requestApproval',
  'item/fileChange/requestApproval',
  'item/permissions/requestApproval',
  'item/tool/requestUserInput',
]);

export type PendingControl = {
  opId: string;
  action: AntigravityControlAction['action'];
  text?: string;
  images?: DraftImage[];
  since: number;
  status: 'pending' | 'accepted' | 'unknown';
};

const opIdShape = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const actions = new Set(['send_model', 'respond', 'stop']);

export function parsePendingControl(raw: string | null): PendingControl | null {
  try {
    if (!raw) return null;
    if (opIdShape.test(raw)) return { opId: raw, action: 'send_model', since: 0, status: 'unknown' };
    const op = JSON.parse(raw) as PendingControl;
    if (op && typeof op.opId === 'string' && opIdShape.test(op.opId) && actions.has(op.action) &&
        Number.isFinite(op.since) && ['pending', 'accepted', 'unknown'].includes(op.status) &&
        (op.text === undefined || typeof op.text === 'string') &&
        (op.images === undefined || isValidDraftImageList(op.images, maxAntigravityImages))) return op;
  } catch { /* The scoped draft remains available if this checkpoint cannot be read. */ }
  return null;
}

function restoreOperation(key: string): PendingControl | null {
  try { return parsePendingControl(localStorage.getItem(key)); }
  catch { return null; }
}

function recordOperation(key: string, operation: PendingControl | null, requirePersistence = false) {
  try {
    if (operation) writeCriticalStorage(key, JSON.stringify(operation));
    else localStorage.removeItem(key);
  } catch (error) { if (requirePersistence) throw error; /* Keep uncertain results in memory. */ }
}

export const ANTIGRAVITY_CONTROL_ACTIVE_POLL_MS = 2500;
export const ANTIGRAVITY_CONTROL_IDLE_POLL_MS = 10_000;
export const ANTIGRAVITY_CONTROL_OPERATION_TIMEOUT_MS = 130_000;
export const ANTIGRAVITY_CONTROL_STATE_STALE_MS = 14_000;
export const ANTIGRAVITY_CONTROL_RETRY_DELAY_MS = 1_200;
export const ANTIGRAVITY_CONTROL_RETRY_WINDOW_MS = 35_000;

export function antigravityControlPollInterval(activeWork: boolean): number {
  return activeWork ? ANTIGRAVITY_CONTROL_ACTIVE_POLL_MS : ANTIGRAVITY_CONTROL_IDLE_POLL_MS;
}

export function nextPendingControlStatus(
  previous: PendingControl['status'],
  incoming: 'pending' | 'accepted' | 'unknown',
  since: number,
  now = Date.now(),
): PendingControl['status'] {
  if (previous === 'accepted' && incoming === 'pending') return previous;
  if (previous === 'unknown') {
    if (incoming === 'accepted' && now - since <= ANTIGRAVITY_CONTROL_OPERATION_TIMEOUT_MS) return 'accepted';
    return previous;
  }
  return incoming;
}

export function shouldRefreshAntigravityControlSnapshot(
  action: AntigravityControlAction['action'],
  snapshot: AntigravityControlSnapshot | undefined,
  sampledAt: number | undefined,
  now = Date.now(),
): boolean {
  if (action === 'stop') return true;
  if (action !== 'send_model') return false;
  if (!snapshot || snapshot.canSendModel === false || !snapshot.stateVersion) return true;
  return sampledAt === undefined || now - sampledAt > ANTIGRAVITY_CONTROL_STATE_STALE_MS;
}

function isDefiniteControlFailure(error: unknown): boolean {
  const failure = error as (AntigravityGatewayError & { definite?: boolean }) | null | undefined;
  return Boolean(failure?.definite || failure?.data?.definite);
}

export async function runAntigravityControlSubmit(deps: {
  origin: string;
  conversationId: string;
  revision: string;
  stateVersion?: string;
  action: AntigravityControlAction;
  operation: PendingControl;
  api?: Pick<typeof gateway, 'submitAntigravityControl'>;
  stillHere: () => boolean;
  isHidden?: () => boolean;
  getPending: () => PendingControl | null;
  remember: (operation: PendingControl | null, requirePersistence?: boolean) => void;
  clearStoredIfMatching: () => void;
  reconcile: (operation: PendingControl, receipt: AntigravityControlReceipt) => boolean;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}) {
  const {
    origin, conversationId, revision, stateVersion, action, operation,
    api = gateway, stillHere, isHidden = () => typeof document !== 'undefined' && document.hidden,
    getPending, remember, clearStoredIfMatching, reconcile,
    sleep = ms => new Promise<void>(resolve => globalThis.setTimeout(resolve, ms)),
    now = Date.now,
  } = deps;
  const sendOnce = () => api.submitAntigravityControl({
    ...action, gateway: origin, conversationId, revision, opId: operation.opId,
    ...(stateVersion ? { stateVersion } : {}),
  });
  let finalError: unknown;
  try {
    const receipt = await sendOnce();
    if (stillHere() && !reconcile(operation, receipt)) remember({ ...operation, status: 'unknown' });
    return;
  } catch (firstError) {
    finalError = firstError;
    const canRetry = !isDefiniteControlFailure(firstError) && stillHere() &&
      getPending()?.opId === operation.opId && !isHidden() &&
      now() - operation.since < ANTIGRAVITY_CONTROL_RETRY_WINDOW_MS;
    if (canRetry) {
      await sleep(ANTIGRAVITY_CONTROL_RETRY_DELAY_MS);
      if (!stillHere() || getPending()?.opId !== operation.opId) return;
      if (!isHidden() && now() - operation.since < ANTIGRAVITY_CONTROL_RETRY_WINDOW_MS) {
        try {
          const retryReceipt = await sendOnce();
          if (stillHere() && !reconcile(operation, retryReceipt)) remember({ ...operation, status: 'unknown' });
          return;
        } catch (retryError) {
          finalError = retryError;
        }
      }
    }
  }
  if (!getPending() || isDefiniteControlFailure(finalError)) {
    if (stillHere()) remember(null);
    else clearStoredIfMatching();
    throw finalError;
  }
  if (stillHere()) remember({ ...operation, status: 'unknown' });
}

export function useAntigravityControl(origin: string, conversationId: string, revision: string | null,
  enabled: boolean, watch: boolean, onResult: (operation: PendingControl, receipt: AntigravityControlReceipt) => void,
  activeWork = false, channel?: CodexChannel) {
  const writeApi = useMemo(() => createAntigravityTransport(channel), [channel]);
  const scope = enabled && revision ? JSON.stringify([origin, conversationId, revision]) : null;
  const operationKey = 'deskduo-antigravity-control:' + JSON.stringify([origin, conversationId]);
  const [sample, setSample] = useState<{ scope: string; value: AntigravityControlSnapshot; sampledAt: number }>();
  const [refresh, setRefresh] = useState(0);
  const [pending, setPending] = useState(() => restoreOperation(operationKey));
  const [checkedOp, setCheckedOp] = useState<string>();
  const pendingRef = useRef(pending);
  const onResultRef = useRef(onResult);
  onResultRef.current = onResult;
  const submitting = useRef(false);
  const mounted = useRef(false);
  const currentScope = useRef(scope);
  const currentOperationKey = useRef(operationKey);
  const readRef = useRef<(() => Promise<void>) | undefined>(undefined);
  currentScope.current = scope;
  currentOperationKey.current = operationKey;

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    setSample(undefined);
    if (!scope || !revision) {
      readRef.current = undefined;
      return;
    }
    let active = true;
    let reading = false;
    const read = async () => {
      if (reading) return;
      reading = true;
      try {
        const value = await gateway.getAntigravityControl({ gateway: origin, conversationId });
        if (!active || currentScope.current !== scope) return;
        if (value.provider !== 'antigravity' || value.conversationId !== conversationId ||
            value.revision !== revision || !Array.isArray(value.models) || !Array.isArray(value.requests)) {
          setSample(undefined);
          return;
        }
        const models = value.models.filter(item => item && typeof item.id === 'string' && item.id.length > 0 &&
          typeof item.label === 'string' && item.label.length > 0);
        setSample({ scope, sampledAt: Date.now(), value: {
          ...value,
          canStop: value.canStop === true,
          models,
          currentModel: models.find(model => model.id === value.currentModel?.id),
          requests: value.requests.filter(item => item && supportedRequests.has(item.method) &&
            (typeof item.requestId === 'string' || Number.isSafeInteger(item.requestId)) &&
            item.params && typeof item.params === 'object' &&
            item.params.threadId === conversationId && item.params.turnId === revision),
        } });
      } catch {
        if (active && currentScope.current === scope) setSample(undefined);
      } finally { reading = false; }
    };
    readRef.current = read;
    const onVisibility = () => {
      if (!document.hidden) void read();
    };
    document.addEventListener('visibilitychange', onVisibility);
    void read();
    return () => {
      active = false;
      document.removeEventListener('visibilitychange', onVisibility);
      if (readRef.current === read) readRef.current = undefined;
    };
  }, [scope, revision, origin, conversationId, refresh]);

  const snapshot = sample?.scope === scope ? sample?.value : undefined;
  const snapshotSampledAt = sample?.scope === scope ? sample?.sampledAt : undefined;
  const effectiveActiveWork = activeWork || Boolean(pending) ||
    snapshot?.runState === 'running' || snapshot?.runState === 'waiting';

  useEffect(() => {
    if (!scope || !watch) return;
    const timer = window.setInterval(() => { if (!document.hidden) void readRef.current?.(); },
      antigravityControlPollInterval(effectiveActiveWork));
    return () => window.clearInterval(timer);
  }, [scope, watch, effectiveActiveWork]);
  const reread = useCallback(() => {
    setSample(undefined);
    setRefresh(value => value + 1);
  }, []);

  const remember = useCallback((operation: PendingControl | null, requirePersistence = false) => {
    recordOperation(operationKey, operation, requirePersistence);
    pendingRef.current = operation;
    setPending(operation);
  }, [operationKey]);

  const reconcile = useCallback((operation: PendingControl, receipt: AntigravityControlReceipt) => {
    if (pendingRef.current?.opId !== operation.opId || receipt.provider !== 'antigravity' ||
        receipt.conversationId !== conversationId || receipt.opId !== operation.opId || receipt.action !== operation.action) return false;
    if (receipt.status === 'pending' || receipt.status === 'accepted' || receipt.status === 'unknown') {
      const status = nextPendingControlStatus(pendingRef.current.status, receipt.status, pendingRef.current.since);
      if (pendingRef.current.status !== status) remember({ ...operation, status });
      if (operation.action === 'send_model') {
        emitControlDelivery(
          origin,
          conversationId,
          operation.opId,
          status === 'unknown' ? 'uncertain' : 'submitting',
          status === 'unknown' ? '发送结果未确认，请核对原对话。' : '已提交，等待原对话确认。',
          true,
        );
      }
      return true;
    }
    if (receipt.status !== 'applied' && receipt.status !== 'state_changed' && receipt.status !== 'failed') return false;
    remember(null);
    if (operation.action === 'send_model') {
      const ok = receipt.status === 'applied';
      emitControlDelivery(
        origin,
        conversationId,
        operation.opId,
        ok ? 'accepted' : 'failed',
        ok ? '电脑已接收，请在原会话查看后续执行。'
          : receipt.status === 'state_changed' ? '原对话状态已变化，草稿已保留。' : 'Antigravity 未能处理此操作，草稿已保留。',
        !ok,
      );
    }
    onResultRef.current(operation, receipt);
    reread();
    return true;
  }, [conversationId, origin, remember, reread]);

  const pendingId = pending?.opId;
  useEffect(() => {
    if (!channel || !enabled || !pendingId) return;
    return channel.subscribe(frame => {
      if (frame.type !== 'event' || frame.method !== 'provider/antigravity/control/operation/changed') return;
      const operation = pendingRef.current;
      if (!operation || operation.opId !== pendingId) return;
      reconcile(operation, frame.params as AntigravityControlReceipt);
    }, 'antigravity');
  }, [channel, enabled, pendingId, reconcile]);

  useEffect(() => {
    if (!enabled || !pendingId) return;
    let active = true;
    let reading = false;
    const poll = async () => {
      const operation = pendingRef.current;
      if (!operation || operation.opId !== pendingId || submitting.current || reading) return;
      reading = true;
      try {
        const receipt = await writeApi.getAntigravityControlOperation({ gateway: origin, conversationId,
          opId: operation.opId, action: operation.action });
        if (active) reconcile(operation, receipt);
      } catch (error) {
        if (active && pendingRef.current?.opId === operation.opId &&
            (error as AntigravityGatewayError)?.data?.httpStatus === 404) remember({ ...operation, status: 'unknown' });
      } finally {
        const latest = pendingRef.current;
        if (active && latest?.opId === operation.opId) {
          if (latest.status !== 'unknown' && Date.now() - latest.since > ANTIGRAVITY_CONTROL_OPERATION_TIMEOUT_MS) {
            remember({ ...latest, status: 'unknown' });
          }
          setCheckedOp(operation.opId);
        }
        reading = false;
      }
    };
    const onVisibility = () => {
      if (!document.hidden) void poll();
    };
    document.addEventListener('visibilitychange', onVisibility);
    void poll();
    const activePollMs = channel?.supportsProviderRpc() ? 8000 : 1500;
    const timer = window.setInterval(() => { if (!document.hidden) void poll(); }, pending?.status === 'unknown' ? 12000 : activePollMs);
    return () => {
      active = false;
      document.removeEventListener('visibilitychange', onVisibility);
      window.clearInterval(timer);
    };
  }, [channel, enabled, origin, conversationId, pendingId, pending?.since, pending?.status, reconcile, remember, writeApi]);

  const submit = async (action: AntigravityControlAction, draftImages?: DraftImage[], delivery?: DeliveryObserver) => {
    if (!scope || !revision || action.action === 'respond' && !snapshot || submitting.current || pendingRef.current || restoreOperation(operationKey)) {
      if (delivery) {
        emitControlDelivery(origin, conversationId, delivery.opId, 'failed', '原对话状态尚未确认，请重新读取后再操作。', true);
      }
      throw new Error('原对话状态尚未确认，请重新读取后再操作。');
    }
    submitting.current = true;
    let selected = snapshot;
    if (shouldRefreshAntigravityControlSnapshot(action.action, selected, snapshotSampledAt)) {
      try {
        selected = await gateway.getAntigravityControl({ gateway: origin, conversationId });
        if (selected.provider !== 'antigravity' || selected.conversationId !== conversationId || !selected.stateVersion ||
            (action.action === 'stop' ? !selected.canStop : selected.revision !== revision || selected.canSendModel === false)) {
          throw new Error(action.action === 'stop' ? 'Antigravity 当前没有可立即停止的主任务。'
            : '桌面还未确认可以用所选模型开启下一轮。草稿已保留。');
        }
      } catch (error) {
        submitting.current = false;
        if (delivery) {
          emitControlDelivery(
            origin,
            conversationId,
            delivery.opId,
            'failed',
            error instanceof Error ? error.message : '桌面还未确认可以用所选模型开启下一轮。草稿已保留。',
            true,
          );
        }
        reread();
        throw error;
      }
    }
    const opId = delivery?.opId || crypto.randomUUID();
    if (delivery) {
      controlDeliveryObservers.set(opId, delivery.onUpdate);
      emitControlDelivery(origin, conversationId, opId, 'submitting', '正在提交到电脑…', true);
    }
    const operation: PendingControl = { opId, action: action.action, since: Date.now(), status: 'pending',
      ...(action.action === 'send_model' ? {
        text: action.text,
        ...(draftImages?.length ? { images: draftImages } : {}),
      } : {}) };
    const stillHere = () => mounted.current && currentOperationKey.current === operationKey;
    try {
      if (!stillHere() || currentScope.current !== scope) throw new Error('连接或对话已变化，操作没有发出。');
      remember(operation, true);
      await runAntigravityControlSubmit({
        origin,
        conversationId,
        revision: selected?.revision ?? revision,
        stateVersion: selected?.stateVersion,
        action,
        operation,
        api: writeApi,
        stillHere,
        getPending: () => pendingRef.current,
        remember,
        clearStoredIfMatching: () => {
          if (restoreOperation(operationKey)?.opId === operation.opId) recordOperation(operationKey, null);
        },
        reconcile,
      });
      const latestPending = pendingRef.current as PendingControl | null;
      if (delivery && latestPending?.opId === opId && latestPending.status === 'unknown') {
        emitControlDelivery(origin, conversationId, opId, 'uncertain', '发送结果未确认，请先核对原对话。', true);
      }
    } catch (error) {
      if (delivery) {
        emitControlDelivery(
          origin,
          conversationId,
          opId,
          'failed',
          error instanceof Error ? error.message : '发送失败，草稿已保留。',
          true,
        );
      }
      throw error;
    } finally {
      if (stillHere()) reread();
      submitting.current = false;
    }
  };

  const checkingPrevious = pending?.status === 'unknown' && enabled && checkedOp !== pending.opId;
  function queueUpdated(target: string, action: 'cancel' | 'send_now') {
    const op = pendingRef.current;
    if (op?.action !== 'send_model' || op.opId !== target) return false;
    remember(action === 'cancel' ? null : { ...op, since: Date.now(), status: 'accepted' });
    return true;
  }
  return { snapshot, submit, queueUpdated, pendingOpId: pending?.opId, working: Boolean(pending && (pending.status !== 'unknown' || checkingPrevious)),
    checkingPrevious, uncertain: pending?.status === 'unknown' && !checkingPrevious, accepted: pending?.status === 'accepted', reread, acknowledge: () => {
    if (submitting.current) return;
    remember(null);
    reread();
  } };
}
