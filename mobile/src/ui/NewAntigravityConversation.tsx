import { providerImages } from '../provider-images';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { antigravityCreateModelId, antigravityDefaultModel, antigravityModelLabel, useAntigravityModelSettings } from '../antigravity-models';
import type { CodexChannel } from '../codex-channel';
import { openCodexDraft } from '../codex-drafts';
import { antigravityNewChatKey, gateway, type AgentModel, type AntigravityCreateOperation, type AntigravityGatewayError, type AntigravityProject } from '../gateway';
import { ChoiceSheet } from './ChoiceSheet';
import { ChevronDown, FolderIcon } from './icons';
import type { ChatActions, ChatModel } from './types';

export const antigravityNewChatId = 'antigravity-unsent-chat';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const maxPrompt = 4000;
const operationTimeout = 60_000;
const uncertainNotice = '上次创建结果尚未确认。可核对结果或另开新对话，原消息不会自动重发。';
const rejectedBeforeCreation = new Set([
  'INVALID_REQUEST', 'SESSION_EXPIRED', 'GATEWAY_CHANGED', 'OFFLINE',
  'forbidden', 'project_not_verified', 'invalid_text', 'RATE_LIMIT', 'unsupported', 'unconfigured', 'create_unavailable',
]);
type Pending = {
  opId: string; projectId: string; text: string; draftText?: string; draftRevision?: number; imageIds?: string[]; model: string; startedAt: number;
  phase: 'submitting' | 'submitted' | 'unknown';
};
type Slot = { projectId?: string; pending?: Pending; draftId?: string };
type Selection = Slot & { previous?: Slot };

function readSlot(value?: Slot): Slot {
  const draftId = typeof value?.draftId === 'string' && uuid.test(value.draftId) ? value.draftId : undefined;
  if (typeof value?.projectId !== 'string' || !uuid.test(value.projectId)) return {};
  const pending = value.pending;
  if (pending && typeof pending.opId === 'string' && uuid.test(pending.opId) && pending.projectId === value.projectId
    && typeof pending.text === 'string' && pending.text.length <= maxPrompt && Number.isFinite(pending.startedAt)
    && Date.now() - pending.startedAt <= 10 * 60_000
    && ['submitting', 'submitted', 'unknown'].includes(pending.phase)) {
    const model = typeof pending.model === 'string' && antigravityCreateModelId.test(pending.model) ? pending.model : antigravityDefaultModel;
    const draftText = typeof pending.draftText === 'string' && pending.draftText.length <= maxPrompt ? pending.draftText : undefined;
    return { draftId, projectId: value.projectId, pending: { ...pending, model, ...(draftText !== undefined ? { draftText } : {}) } };
  }
  return { draftId, projectId: value.projectId };
}

// Keep the unconfirmed request and its attachments in their original draft.
// A deterministic ID also recovers edits if the page closes before the next save.
function freshSelection({ projectId, pending, draftId, previous }: Selection): Selection {
  if (!pending) return { projectId, draftId, previous };
  const next = previous && !previous.pending ? previous : { projectId, draftId: pending.opId };
  return { ...next, previous: { projectId, pending, draftId } };
}

function clearDraft(origin: string, slot: Slot) {
  const draft = openCodexDraft(origin, draftThread(slot), 'antigravity');
  draft.confirmImages(draft.get().images?.map(image => image.id));
  draft.edit('');
  draft.acknowledge();
}

export function resetCreation(origin: string, selection: Selection): Selection {
  clearDraft(origin, selection);
  if (selection.previous) clearDraft(origin, selection.previous);
  return { projectId: selection.projectId, draftId: crypto.randomUUID(), pending: undefined, previous: undefined };
}

function draftThread(slot: Slot) {
  return slot.draftId ? antigravityNewChatId + '-' + slot.draftId : antigravityNewChatId;
}

export function readSelection(origin: string): Selection {
  try {
    const value: Selection | null = JSON.parse(localStorage.getItem(antigravityNewChatKey(origin)) ?? 'null');
    const previous = readSlot(value?.previous);
    const slot = readSlot(value ?? undefined);
    const expired = Boolean(value?.pending && !slot.pending);
    const previousExpired = Boolean(value?.previous?.pending && !previous.pending);
    // Never auto-delete user drafts or attachments on timeout; only unlock the stale pending op.
    const selection = freshSelection({ ...slot, previous: previous.projectId && !previousExpired ? previous : undefined });
    if (expired || previousExpired) {
      try { localStorage.setItem(antigravityNewChatKey(origin), JSON.stringify(selection)); }
      catch { /* Keep the unlocked selection in memory when storage is unavailable. */ }
    }
    return selection;
  } catch { return {}; }
}

function matchesReceipt(value: unknown, pending: Pending): value is AntigravityCreateOperation {
  if (!value || typeof value !== 'object') return false;
  const operation = value as Partial<AntigravityCreateOperation>;
  if (operation.provider !== 'antigravity' || operation.mode !== 'create' ||
    operation.opId !== pending.opId || operation.projectId !== pending.projectId) return false;
  if (operation.status === 'applied') {
    return typeof operation.conversationId === 'string' && uuid.test(operation.conversationId)
      && operation.conversationId.toLowerCase() !== pending.projectId.toLowerCase();
  }
  return operation.conversationId === null
    && ['pending', 'accepted', 'unknown', 'failed', 'state_changed'].includes(operation.status ?? '');
}

export function NewAntigravityConversation({ origin, connected, canCreate = true, models = [], commands, channel, onSent, children }: {
  origin: string;
  connected: boolean;
  canCreate?: boolean;
  models?: AgentModel[];
  commands?: ChatModel['commands'];
  channel: CodexChannel;
  onSent: (conversationId: string) => void;
  children: (chat: ChatModel, actions: ChatActions, intro: ReactNode) => ReactNode;
}) {
  const [selection, setSelection] = useState(() => readSelection(origin));
  const receipt = useRef(selection);
  const [projectList, setProjectList] = useState<AntigravityProject[]>();
  const [projectError, setProjectError] = useState('');
  const [projectCheck, setProjectCheck] = useState(0);
  const [showProjects, setShowProjects] = useState(false);
  const [chosen, setModelId] = useState('');
  const available = models.length ? models : [{ id: antigravityDefaultModel, label: antigravityModelLabel(antigravityDefaultModel) }];
  const modelId = selection.pending?.model ?? available.find(m => m.id === chosen)?.id
    ?? available.find(m => m.id === antigravityDefaultModel)?.id ?? available[0].id;
  const modelSettings = useAntigravityModelSettings(available, modelId, setModelId);

  const [error, setError] = useState('');
  const [checking, setChecking] = useState(false);
  const query = useRef<string | undefined>(undefined);
  const mounted = useRef(false);
  const onConfirmed = useRef(onSent);
  onConfirmed.current = onSent;
  const threadId = draftThread(selection);
  const draft = useMemo(() => openCodexDraft(origin, threadId, 'antigravity'), [origin, threadId]);
  const current = useSyncExternalStore(draft.subscribe, draft.get);
  const photos = providerImages(draft, origin, threadId, 'antigravity');
  const project = projectList?.find(item => item.id === selection.projectId);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    if (!connected || !canCreate) return;
    let active = true;
    setProjectList(undefined);
    setProjectError('');
    void gateway.listAntigravityProjects({ gateway: origin }).then(result => {
      if (!active) return;
      if (result.provider !== 'antigravity' || !Array.isArray(result.data)) throw new Error('项目列表格式无效。');
      const items = new Map<string, AntigravityProject>();
      for (const item of result.data) {
        if (typeof item?.id === 'string' && uuid.test(item.id) &&
          typeof item.name === 'string' && item.name.trim() && item.name.length <= 160) {
          const id = item.id.toLowerCase();
          items.set(id, { id, name: item.name });
        }
      }
      const first = items.keys().next().value;
      if (first && !receipt.current.pending && !items.has(receipt.current.projectId ?? '')) save({ projectId: first });
      setProjectList([...items.values()]);
    }).catch(failure => {
      if (active) setProjectError(failure?.message || '暂时无法读取 Antigravity 项目。');
    });
    return () => { active = false; };
  }, [canCreate, connected, origin, projectCheck]);

  const save = useCallback((slot: Selection, requirePersistence = false) => {
    const { draftId, previous } = receipt.current;
    const next = { draftId, previous, ...slot };
    try { localStorage.setItem(antigravityNewChatKey(origin), JSON.stringify(next)); }
    catch { if (requirePersistence) return false; }
    receipt.current = next;
    setSelection(next);
    return true;
  }, [origin]);

  const receive = useCallback((value: unknown): false | 'handled' | 'applied' => {
    const pending = receipt.current.pending;
    if (!pending || !matchesReceipt(value, pending)) return false;
    const { projectId } = pending;
    if (value.status === 'applied' || value.status === 'accepted') draft.confirmImages(pending.imageIds);
    if (value.status === 'applied') {
      const state = draft.get();
      const currentText = state.text.trim();
      const submittedDraft = pending.draftText ?? pending.text;
      const unchanged = pending.draftRevision !== undefined
        ? draft.revision() === pending.draftRevision
        : (!currentText || currentText === pending.text || currentText === submittedDraft);
      if (unchanged && currentText) {
        draft.edit('');
      }
      draft.acknowledge();
      const cleanSlot: Selection = { projectId, draftId: crypto.randomUUID(), pending: undefined, previous: undefined };
      try {
        const storedRaw = localStorage.getItem(antigravityNewChatKey(origin));
        const stored = storedRaw ? JSON.parse(storedRaw) as Selection : null;
        if (!stored || stored.pending?.opId === pending.opId) {
          localStorage.setItem(antigravityNewChatKey(origin), JSON.stringify(cleanSlot));
        } else if (stored.previous?.pending?.opId === pending.opId) {
          // User already switched to a newer draft; only strip the completed previous slot.
          const { previous: _done, ...rest } = stored;
          localStorage.setItem(antigravityNewChatKey(origin), JSON.stringify(rest));
        }
      } catch { /* Keep clean state in memory if storage is unavailable. */ }
      receipt.current = cleanSlot;
      if (mounted.current) {
        setSelection(cleanSlot);
        onConfirmed.current(value.conversationId);
      }
      return 'applied';
    }
    if (!mounted.current) return false;
    if (value.status === 'state_changed' || value.status === 'failed') {
      save({ projectId });
      setError(value.code === 'project_not_verified' ? '这个项目暂不可选。草稿已保留，请重新选择项目。'
        : 'Antigravity 未能创建对话。草稿已保留。');
    } else if (value.status === 'unknown' && pending.phase !== 'unknown') {
      save({ projectId, pending: { ...pending, phase: 'unknown' } });
    } else if ((value.status === 'pending' || value.status === 'accepted') && pending.phase === 'submitting') {
      save({ projectId, pending: { ...pending, phase: 'submitted' } });
    }
    return 'handled';
  }, [draft, origin, save]);

  const markUnknown = useCallback((opId: string) => {
    const pending = receipt.current.pending;
    if (mounted.current && pending?.opId === opId && pending.phase !== 'unknown') {
      save({ projectId: pending.projectId, pending: { ...pending, phase: 'unknown' } });
    }
  }, [save]);

  const check = useCallback(async () => {
    const pending = receipt.current.pending;
    if (!connected || !pending || query.current === pending.opId) return;
    query.current = pending.opId;
    setChecking(true);
    try {
      const result = await gateway.getAntigravityOperation({ gateway: origin, opId: pending.opId, projectId: pending.projectId });
      if (!receive(result) || Date.now() - pending.startedAt >= operationTimeout) markUnknown(pending.opId);
    } catch {
      if (Date.now() - pending.startedAt >= operationTimeout) markUnknown(pending.opId);
    } finally {
      if (query.current === pending.opId) {
        query.current = undefined;
        if (mounted.current) setChecking(false);
      }
    }
  }, [connected, markUnknown, origin, receive]);

  useEffect(() => channel.subscribe(frame => {
    if (frame.type === 'event' && frame.method === 'provider/antigravity/operation/changed') receive(frame.params);
  }, 'antigravity'), [channel, receive]);
  const pendingId = selection.pending?.opId;
  useEffect(() => {
    if (pendingId) void check();
  }, [check, pendingId]);
  useEffect(() => {
    if (!connected || !pendingId) return;
    const interval = selection.pending?.phase === 'unknown' ? 5_000 : 2_000;
    const timer = setInterval(() => void check(), interval);
    return () => clearInterval(timer);
  }, [check, connected, pendingId, selection.pending?.phase]);

  const acknowledgeDraft = () => {
    query.current = undefined;
    save(resetCreation(origin, receipt.current));
    setChecking(false);
    setError('');
  };
  const actions: ChatActions = {
    acknowledgeDraft,
    loadOlder() {}, stop() {}, answer() {},
    draftChanged: draft.edit, ...photos.actions,
    refresh() { setProjectCheck(value => value + 1); void check(); },
    async send(text, mode) {
      const value = text.trim();
      const { projectId, pending: previous } = receipt.current;
      if (!connected || !canCreate || mode !== 'idle' || previous || (!value && !current.images?.length) || !projectId || project?.id !== projectId) return false;
      if (value.length > maxPrompt || value.includes('\0')) {
        setError('首条消息最多 4,000 字，且不能包含空字符。');
        return false;
      }
      // Freeze draft snapshot BEFORE async photo upload so edits typed during upload are never wiped.
      const snapshot = draft.get();
      const rawDraftText = snapshot.text.trim();
      const draftRevision = draft.revision();
      const frozenImageIds = snapshot.images?.map(image => image.id);
      const action = draft.begin();
      if (!action) return false;
      let prompt: string;
      try { prompt = await photos.prompt(value); }
      finally { action.finish(); }
      if (!mounted.current) return false;
      if (prompt.length > maxPrompt) throw Error('首条消息含图片路径最多 4,000 字，草稿已保留。');
      const pending: Pending = { opId: crypto.randomUUID(), projectId, text: value, draftText: rawDraftText, draftRevision, model: modelId,
        imageIds: frozenImageIds,
        phase: 'submitting', startedAt: Date.now() };
      if (!save({ projectId, pending }, true)) {
        setError('手机无法保存这次操作的记录，请稍后重试。草稿已保留。');
        return false;
      }
      setError('');
      try {
        const result = await gateway.createAntigravityConversation({
          gateway: origin, opId: pending.opId, projectId, text: prompt, model: pending.model,
        });
        const outcome = receive(result);
        if (!outcome) markUnknown(pending.opId);
        if (outcome === 'applied') return true;
      } catch (error) {
        const active = receipt.current.pending;
        if (mounted.current && active?.opId === pending.opId) {
          const failure = error as AntigravityGatewayError;
          if (active.phase === 'submitting' && failure?.data?.definite === true && rejectedBeforeCreation.has(failure.code)) {
            save({ projectId });
            setError(failure.message || '暂时无法新建 Antigravity 对话。草稿已保留。');
            if (failure.code === 'project_not_verified') setProjectCheck(value => value + 1);
          } else markUnknown(pending.opId);
        }
      }
      return false;
    },
  };

  const { pending, previous } = selection;
  const switchDraft = () => {
    const { projectId, draftId } = selection;
    const next = pending ? freshSelection(selection)
      : previous && { ...previous, previous: { projectId, draftId } };
    if (!next || receipt.current !== selection) return;
    if (!save(next, true)) {
      setError('无法保存当前草稿，请稍后重试。');
      return;
    }
    query.current = undefined;
    setChecking(false);
    setError('');
    setProjectCheck(value => value + 1);
  };
  const chat: ChatModel = {
    commands,
    thread: { id: threadId, agent: 'antigravity',
      ref: { gateway: origin, provider: 'antigravity', conversationId: threadId },
      title: '新对话', project: project?.name, updatedAt: 0, state: 'idle' },
    messages: [], running: false, hasOlder: false, loadingOlder: false, loading: false, requests: [],
    modelSettings, showUsage: false, ready: connected && canCreate && Boolean(project),
    working: current.working || Boolean(pending && pending.phase !== 'unknown'), uncertain: pending?.phase === 'unknown',
    notice: pending?.phase === 'unknown' ? uncertainNotice : pending?.phase === 'submitted' ? '已提交，正在等待原对话创建。'
      : pending ? '正在提交首条消息…' : undefined,
    error: error || projectError, draft: current.text, draftImages: current.images, imageOrigin: origin,
    capabilities: { send: true, queue: false, steer: false, stop: false, approve: false },
  };
  const intro = <main className="dd-new-chat">
    <section>
      <p className="dd-new-label">项目</p>
      <button type="button" className="dd-model-option" aria-label="选择项目" aria-haspopup="dialog"
        disabled={!connected || !canCreate || current.working || Boolean(pending) || !projectList?.length} onClick={() => setShowProjects(true)}>
        <FolderIcon size={18} /><span>{project?.name ?? (!connected || !canCreate || projectList ? '选择项目' : '正在读取项目…')}</span><ChevronDown size={14} />
      </button>
      {connected && !canCreate && !pending && <p className="dd-notice" role="status">电脑暂时无法新建 Antigravity 对话。</p>}
      {projectList?.length === 0 && <p className="dd-notice" role="status">电脑当前没有可选的 Antigravity 项目。</p>}
      {!pending && Boolean(current.text.trim() || current.images?.length) && <button type="button" className="dd-chip"
        disabled={current.working} onClick={() => clearDraft(origin, selection)}>清空草稿</button>}
      {pending && <button type="button" className="dd-chip" onClick={() => void check()}
        disabled={checking || !connected}>核对创建结果</button>}
      {(pending?.phase === 'unknown' || previous) && <button type="button" className="dd-chip"
        disabled={current.working} onClick={acknowledgeDraft}>清除重开</button>}
      {(pending || previous) && <button type="button" className="dd-chip" disabled={current.working} onClick={switchDraft}>
        {pending ? '另开新对话' : previous?.pending ? '查看上次创建' : '切换草稿'}
      </button>}
    </section>
    {showProjects && <ChoiceSheet title="选择项目" onClose={() => setShowProjects(false)}>
      <div className="dd-model-list">
        {projectList?.map(item => <button type="button" className="dd-model-option"
          aria-pressed={item.id === project?.id} key={item.id}
          onClick={() => { save({ projectId: item.id }); setError(''); setShowProjects(false); }}>
          <strong>{item.name}</strong>{item.id === project?.id && <span className="dd-choice-tick" aria-hidden="true">✓</span>}
        </button>)}
      </div>
    </ChoiceSheet>}
  </main>;
  return children(chat, actions, intro);
}
