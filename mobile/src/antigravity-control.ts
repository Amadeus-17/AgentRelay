import { useCallback, useEffect, useRef, useState } from 'react';
import {
  gateway, type AntigravityControlAction, type AntigravityControlReceipt, type AntigravityControlSnapshot,
  type AntigravityGatewayError,
} from './gateway';

const supportedRequests = new Set([
  'item/commandExecution/requestApproval',
  'item/fileChange/requestApproval',
  'item/permissions/requestApproval',
  'item/tool/requestUserInput',
]);

type PendingControl = {
  opId: string;
  action: AntigravityControlAction['action'];
  text?: string;
  since: number;
  status: 'pending' | 'accepted' | 'unknown';
};

const opIdShape = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const actions = new Set(['send_model', 'respond', 'stop']);

function restoreOperation(key: string): PendingControl | null {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    if (opIdShape.test(raw)) return { opId: raw, action: 'send_model', since: 0, status: 'unknown' };
    const op = JSON.parse(raw) as PendingControl;
    if (op && typeof op.opId === 'string' && opIdShape.test(op.opId) && actions.has(op.action) &&
        Number.isFinite(op.since) && ['pending', 'accepted', 'unknown'].includes(op.status) &&
        (op.text === undefined || typeof op.text === 'string')) return op;
  } catch { /* The scoped draft remains available if this checkpoint cannot be read. */ }
  return null;
}

function recordOperation(key: string, operation: PendingControl | null) {
  try {
    if (operation) localStorage.setItem(key, JSON.stringify(operation));
    else localStorage.removeItem(key);
  } catch { /* The current view still tracks uncertain results. */ }
}

export function useAntigravityControl(origin: string, conversationId: string, revision: string | null,
  enabled: boolean, watch: boolean, onResult: (operation: PendingControl, receipt: AntigravityControlReceipt) => void) {
  const scope = enabled && revision ? JSON.stringify([origin, conversationId, revision]) : null;
  const operationKey = 'deskduo-antigravity-control:' + JSON.stringify([origin, conversationId]);
  const [sample, setSample] = useState<{ scope: string; value: AntigravityControlSnapshot }>();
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
  currentScope.current = scope;
  currentOperationKey.current = operationKey;

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    setSample(undefined);
    if (!scope || !revision) return;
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
        setSample({ scope, value: {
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
    void read();
    const timer = watch ? window.setInterval(() => { if (!document.hidden) void read(); }, 2500) : undefined;
    return () => { active = false; window.clearInterval(timer); };
  }, [scope, revision, origin, conversationId, refresh, watch]);

  const snapshot = sample?.scope === scope ? sample?.value : undefined;
  const reread = useCallback(() => {
    setSample(undefined);
    setRefresh(value => value + 1);
  }, []);

  const remember = useCallback((operation: PendingControl | null) => {
    pendingRef.current = operation;
    setPending(operation);
    recordOperation(operationKey, operation);
  }, [operationKey]);

  const reconcile = useCallback((operation: PendingControl, receipt: AntigravityControlReceipt) => {
    if (pendingRef.current?.opId !== operation.opId || receipt.provider !== 'antigravity' ||
        receipt.conversationId !== conversationId || receipt.opId !== operation.opId || receipt.action !== operation.action) return false;
    if (receipt.status === 'pending' || receipt.status === 'accepted' || receipt.status === 'unknown') {
      const previous = pendingRef.current.status;
      const status = previous === 'unknown' || previous === 'accepted' && receipt.status === 'pending' ? previous : receipt.status;
      if (pendingRef.current.status !== status) remember({ ...operation, status });
      return true;
    }
    if (receipt.status !== 'applied' && receipt.status !== 'state_changed' && receipt.status !== 'failed') return false;
    remember(null);
    onResultRef.current(operation, receipt);
    reread();
    return true;
  }, [conversationId, remember, reread]);

  const pendingId = pending?.opId;
  useEffect(() => {
    if (!enabled || !pendingId) return;
    let active = true;
    let reading = false;
    const poll = async () => {
      const operation = pendingRef.current;
      if (!operation || operation.opId !== pendingId || submitting.current || reading) return;
      reading = true;
      try {
        const receipt = await gateway.getAntigravityControlOperation({ gateway: origin, conversationId,
          opId: operation.opId, action: operation.action });
        if (active) reconcile(operation, receipt);
      } catch (error) {
        if (active && pendingRef.current?.opId === operation.opId &&
            (error as AntigravityGatewayError)?.data?.httpStatus === 404) remember({ ...operation, status: 'unknown' });
      } finally {
        const latest = pendingRef.current;
        if (active && latest?.opId === operation.opId) {
          if (latest.status !== 'unknown' && Date.now() - latest.since > 60_000) remember({ ...latest, status: 'unknown' });
          setCheckedOp(operation.opId);
        }
        reading = false;
      }
    };
    void poll();
    const timer = window.setInterval(() => { if (!document.hidden) void poll(); }, pending?.status === 'unknown' ? 12000 : 1500);
    return () => { active = false; window.clearInterval(timer); };
  }, [enabled, origin, conversationId, pendingId, pending?.since, pending?.status, reconcile, remember]);

  const submit = async (action: AntigravityControlAction) => {
    if (!scope || !revision || !snapshot || submitting.current || pendingRef.current || restoreOperation(operationKey)) {
      throw new Error('原对话状态尚未确认，请重新读取后再操作。');
    }
    submitting.current = true;
    const operation: PendingControl = { opId: crypto.randomUUID(), action: action.action, since: Date.now(), status: 'pending',
      ...(action.action === 'send_model' ? { text: action.text } : {}) };
    remember(operation);
    const stillHere = () => mounted.current && currentOperationKey.current === operationKey;
    try {
      const receipt = await gateway.submitAntigravityControl({
        ...action, gateway: origin, conversationId, revision, opId: operation.opId,
        ...(snapshot.stateVersion ? { stateVersion: snapshot.stateVersion } : {}),
      });
      if (stillHere() && !reconcile(operation, receipt)) remember({ ...operation, status: 'unknown' });
    } catch (error) {
      const failure = error as (AntigravityGatewayError & { definite?: boolean }) | null;
      if (failure?.definite || failure?.data?.definite) {
        if (stillHere()) remember(null);
        else if (restoreOperation(operationKey)?.opId === operation.opId) recordOperation(operationKey, null);
        throw error;
      }
    } finally {
      if (stillHere()) reread();
      submitting.current = false;
    }
  };

  const checkingPrevious = pending?.status === 'unknown' && enabled && checkedOp !== pending.opId;
  return { snapshot, submit, working: Boolean(pending && (pending.status !== 'unknown' || checkingPrevious)),
    checkingPrevious, uncertain: pending?.status === 'unknown' && !checkingPrevious, accepted: pending?.status === 'accepted', reread, acknowledge: () => {
    if (submitting.current) return;
    remember(null);
    reread();
  } };
}
