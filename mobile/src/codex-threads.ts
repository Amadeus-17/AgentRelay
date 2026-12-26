import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { isTaskThread } from '../../gateway/src/shared/thread-source';
import type { ServerMessage } from '../../gateway/src/shared/protocol';
import { updateRequestThreads } from './codex-requests';
import { record } from './codex-timeline';
import { gateway } from './gateway';

export interface CodexThread {
  id: string;
  name: string;
  cwd?: string;
  projectName?: string;
  updatedAt: number;
  status: 'active' | 'idle' | 'notLoaded' | 'systemError' | 'unknown';
  awaitingInput: boolean;
}

const maxRecentStatuses = 1500;
const known = new Set<CodexThread['status']>(['active', 'idle', 'notLoaded', 'systemError']);
type StatusFields = Pick<CodexThread, 'status' | 'awaitingInput'>;
type LiveStatus = StatusFields & { expires: number };

function statusFields(value: unknown): StatusFields | undefined {
  if (!value || typeof value !== 'object') return;
  const { type, activeFlags } = value as { type?: CodexThread['status']; activeFlags?: Array<{ type?: string }> };
  if (!type || !known.has(type)) return;
  return {
    status: type,
    awaitingInput: type === 'active' && Array.isArray(activeFlags)
      && activeFlags.some(flag => flag?.type === 'waitingOnApproval' || flag?.type === 'waitingOnUserInput'),
  };
}

function sortedRows(rows: Iterable<CodexThread>): CodexThread[] {
  return [...rows].sort((a, b) => b.updatedAt - a.updatedAt);
}

function compactThreadTitle(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const text = raw.replace(/\s+/g, ' ').trim();
  return text.length <= 120 ? text : text.slice(0, 120).trimEnd() + '…';
}

export function projectThreads(input: unknown): CodexThread[] {
  if (!Array.isArray(input)) throw new Error('电脑返回的对话列表格式无法识别。');
  return input.flatMap(value => {
    if (!value || typeof value.id !== 'string' || !value.id || !isTaskThread(value)) return [];
    const cwd = typeof value.cwd === 'string' ? value.cwd.trim() : '';
    const nativeProject = typeof value.projectName === 'string' ? value.projectName.trim() : '';
    const directoryName = cwd.replace(/[\\/]+$/, '').split(/[\\/]+/).pop();
    const projectName = nativeProject || (directoryName === '.' || directoryName === '..' ? '' : directoryName);
    return [{
      id: value.id,
      name: compactThreadTitle(value.name) || compactThreadTitle(value.preview) || '未命名对话',
      ...(cwd ? { cwd } : {}),
      ...(projectName ? { projectName } : {}),
      updatedAt: Number.isFinite(value.updatedAt) ? value.updatedAt : 0,
      ...(statusFields(value.status) ?? { status: 'unknown', awaitingInput: false }),
    }];
  });
}

export function useCodexThreads(connected: boolean, origin?: string) {
  const [rows, setRows] = useState<CodexThread[]>([]);
  const [questionCounts, setQuestionCounts] = useState<Record<string, number>>();
  const [approvalThreads, setApprovalThreads] = useState(() => new Set<string>());
  const displayRows = useMemo(() => rows.map(row => !row.awaitingInput
    && (approvalThreads.has(row.id) || (questionCounts?.[row.id] ?? 0) > 0)
    ? { ...row, awaitingInput: true } : row), [rows, questionCounts, approvalThreads]);
  const [next, setNext] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState('');
  const cursor = useRef<string | null>(null);
  const loadedMore = useRef(false);
  const cursors = useRef(new Set<string>());
  const pending = useRef<symbol | null>(null);
  const liveStatus = useRef(new Map<string, LiveStatus>());
  const activeTurns = useRef(new Map<string, string>());
  // Desktop can rename, archive or start a thread while a list page is in flight.
  const listChanges = useRef(new Map<string, CodexThread | null>());
  const knownRows = useRef(rows);
  knownRows.current = rows;

  useEffect(() => {
    pending.current = null;
    cursor.current = null;
    loadedMore.current = false;
    cursors.current.clear();
    setRows([]);
    setQuestionCounts(undefined);
    setLoaded(false);
    setNext(null);
    setError('');
  }, [origin]);

  const fetchThreads = useCallback(async (more = false, quiet = false) => {
    const after = more ? cursor.current : null;
    if (!connected || pending.current || (more && !after)) return;
    const current = Symbol();
    pending.current = current;
    const changes = new Map<string, CodexThread | null>();
    listChanges.current = changes;
    if (!quiet) setLoading(true);
    try {
      const page = await gateway.listThreads(after ? { cursor: after } : {});
      if (current !== pending.current) return;
      const incoming = projectThreads(page.data);
      setRows(previous => {
        const merged = new Map((more || loadedMore.current ? previous : []).map(row => [row.id, row]));
        const now = Date.now();
        for (const row of incoming) {
          const current = liveStatus.current.get(row.id);
          if (current && current.expires > now) {
            merged.set(row.id, { ...row, status: current.status, awaitingInput: current.awaitingInput });
          } else {
            liveStatus.current.delete(row.id);
            merged.set(row.id, row);
          }
        }
        for (const [id, row] of changes) {
          if (row) {
            const status = liveStatus.current.get(id);
            merged.set(id, status ? { ...row, status: status.status, awaitingInput: status.awaitingInput } : row);
          } else merged.delete(id);
        }
        return sortedRows(merged.values());
      });
      if (more && after) {
        loadedMore.current = true;
        cursors.current.add(after);
      }
      if (more || !loadedMore.current) {
        cursor.current = typeof page.nextCursor === 'string' && !cursors.current.has(page.nextCursor) ? page.nextCursor : null;
        setNext(cursor.current);
      }
      setLoaded(true);
      setError('');
    } catch (failure) {
      if (current === pending.current) {
        const reason = (failure as { message?: string })?.message;
        setError(reason || '暂时无法读取 Codex 对话列表。');
      }
    } finally {
      if (current === pending.current) {
        pending.current = null;
        setLoading(false);
      }
    }
  }, [connected, origin]);

  useEffect(() => {
    setApprovalThreads(new Set());
    if (!connected) {
      setLoading(false);
      setQuestionCounts(undefined);
      return;
    }
    let observing = true;
    let wakeup: number | undefined;
    const refreshSoon = () => {
      window.clearTimeout(wakeup);
      wakeup = window.setTimeout(() => { if (observing) void fetchThreads(false, true); }, 100);
    };
    const pendingRequests = new Map<string, string>();
    const listener = gateway.addListener('chatFrame', ({ frame }) => {
      if (!observing) return;
      let event: ServerMessage & { provider?: string };
      try { event = JSON.parse(frame); } catch { return; }
      if (!event || (event.provider && event.provider !== 'codex')) return;
      if (updateRequestThreads(pendingRequests, event)) {
        setApprovalThreads(new Set(pendingRequests.values()));
        return;
      }
      if (event.type === 'questions.snapshot' && event.counts && typeof event.counts === 'object') {
        setQuestionCounts(Object.fromEntries(Object.entries(event.counts).filter((entry): entry is [string, number] =>
          Number.isSafeInteger(entry[1]) && Number(entry[1]) > 0)));
        return;
      }
      if (event.type !== 'event') return;
      const params = record(event.params);
      if (!params) return;
      if (event.method === 'thread/started') {
        const [row] = projectThreads([params.thread]);
        if (row) {
          if (pending.current) listChanges.current.set(row.id, row);
          setRows(previous => sortedRows(new Map([...previous.map(item => [item.id, item] as const), [row.id, row]]).values()));
        }
        return;
      }
      const id = params.threadId;
      if (typeof id !== 'string' || !id) return;
      if (event.method === 'thread/archived' || event.method === 'thread/deleted') {
        activeTurns.current.delete(id);
        liveStatus.current.delete(id);
        if (pending.current) listChanges.current.set(id, null);
        setRows(previous => previous.filter(row => row.id !== id));
        return;
      }
      if (event.method === 'thread/unarchived') { refreshSoon(); return; }
      if (event.method === 'thread/name/updated') {
        const name = compactThreadTitle(params.threadName ?? params.name);
        const row = pending.current && listChanges.current.has(id)
          ? listChanges.current.get(id) : knownRows.current.find(row => row.id === id);
        if (row && name) {
          if (pending.current) listChanges.current.set(id, { ...row, name });
          setRows(previous => previous.map(item => item.id === id ? { ...item, name } : item));
        } else refreshSoon();
        return;
      }
      let next: StatusFields | undefined;
      const turn = params.turn as { id?: string } | undefined;
      if (event.method === 'thread/status/changed') {
        next = statusFields(params.status);
        if (next && next.status !== 'active') activeTurns.current.delete(id);
      } else if (event.method === 'turn/started' && turn?.id) {
        activeTurns.current.set(id, turn.id);
        next = { status: 'active', awaitingInput: false };
      } else if (event.method === 'turn/completed' && turn?.id && activeTurns.current.get(id) === turn.id) {
        activeTurns.current.delete(id);
        next = { status: 'idle', awaitingInput: false };
      }
      if (!next) return;
      const patch = next;
      liveStatus.current.set(id, { ...patch, expires: Date.now() + 18_000 });
      if (liveStatus.current.size > maxRecentStatuses) {
        liveStatus.current.delete(liveStatus.current.keys().next().value!);
      }
      setRows(previous => previous.map(row => row.id === id ? { ...row, ...patch } : row));
      if (!knownRows.current.some(row => row.id === id)) refreshSoon();
    });
    // Reconnect from the head. Cursors loaded before an offline archive may be stale.
    cursor.current = null;
    loadedMore.current = false;
    cursors.current.clear();
    setNext(null);
    void fetchThreads();
    const timer = window.setInterval(() => {
      if (!document.hidden) void fetchThreads(false, true);
    }, 4000);
    const onVisibility = () => { if (!document.hidden) void fetchThreads(false, true); };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      observing = false;
      window.clearTimeout(wakeup);
      void listener.then(handle => handle.remove()).catch(() => {});
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibility);
      pending.current = null;
      liveStatus.current.clear();
      activeTurns.current.clear();
    };
  }, [connected, fetchThreads]);

  const refresh = useCallback(() => fetchThreads(), [fetchThreads]);
  const loadMore = useCallback(() => fetchThreads(true), [fetchThreads]);
  return { rows: displayRows, questionCounts, loaded, loading, error, more: Boolean(next), next, refresh, loadMore };
}
