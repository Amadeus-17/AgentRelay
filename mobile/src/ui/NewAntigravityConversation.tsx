import { writeCriticalStorage } from '../mobile-storage';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { antigravityCreateModelId, antigravityDefaultModel, antigravityObservedModelLabel, readHistoricalAntigravityModels } from '../antigravity-models';
import type { CodexChannel } from '../codex-channel';
import { openCodexDraft } from '../codex-drafts';
import { antigravityNewChatKey, gateway, isGatewayReadInterrupted, type AntigravityConversation, type AntigravityCreateOperation, type AntigravityGatewayError, type AntigravityProject } from '../gateway';
import { createAntigravityTransport } from '../provider-actions';
import { ChoiceSheet } from './ChoiceSheet';
import { AgentGlyph, BrainIcon, ChevronDown, FileIcon, FolderIcon, SparkIcon, TerminalIcon } from './icons';
import { resolveStarterDraft, type StarterUndoState } from './NewConversation';
import type { ChatActions, ChatModel } from './types';
import './new-chat.css';

const antigravityStarters = [
  {
    key: 'plan',
    tone: 'plan',
    icon: BrainIcon,
    title: '规划方案',
    sub: '拆解任务与清晰实现路径',
    prompt: '请先调研当前项目相关代码，帮我制定一份清晰的实现方案再动手：\n',
  },
  {
    key: 'module',
    tone: 'read',
    icon: FileIcon,
    title: '读懂模块',
    sub: '理清调用链与核心状态流',
    prompt: '请帮我梳理这个项目的核心模块关系、主要调用链和关键状态流转。',
  },
  {
    key: 'diagnose',
    tone: 'terminal',
    icon: TerminalIcon,
    title: '排查问题',
    sub: '分析现象并验证修复方案',
    prompt: '帮我诊断下面这个问题，先查清根因，再给出可验证的修复方案：\n',
  },
  {
    key: 'polish',
    tone: 'search',
    icon: SparkIcon,
    title: '优化界面',
    sub: '打磨视觉层次与交互细节',
    prompt: '请审视当前页面的视觉层次、响应式布局和交互细节，提出并实施优化：\n',
  },
] as const;

export const antigravityNewChatId = 'antigravity-unsent-chat';
const antigravityStarterPrompts = antigravityStarters.map(item => item.prompt);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const maxPrompt = 4000;
const operationTimeout = 60_000;
const createRetryDelayMs = 1200;
const createRetryWindowMs = 35_000;
const uncertainNotice = '创建结果还没确认。草稿已保留，请核对创建结果或在电脑上查看。';
const rejectedBeforeCreation = new Set([
  'INVALID_REQUEST', 'invalid_request', 'SESSION_EXPIRED', 'GATEWAY_CHANGED', 'OFFLINE', 'NOT_SENT',
  'forbidden', 'project_not_verified', 'invalid_text', 'RATE_LIMIT', 'unsupported', 'unconfigured',
  'provider_unconfigured', 'create_unavailable', 'operation_conflict', 'state_changed',
]);
type Pending = {
  opId: string; projectId: string; text: string; model: string; startedAt: number;
  phase: 'submitting' | 'submitted' | 'unknown';
};
type Selection = { projectId?: string; pending?: Pending };

function readSelection(origin: string): Selection {
  try {
    const value: Selection | null = JSON.parse(localStorage.getItem(antigravityNewChatKey(origin)) ?? 'null');
    if (typeof value?.projectId !== 'string' || !uuid.test(value.projectId)) return {};
    const pending = value.pending;
    if (pending && typeof pending.opId === 'string' && uuid.test(pending.opId) && pending.projectId === value.projectId
      && typeof pending.text === 'string' && pending.text.length <= maxPrompt && Number.isFinite(pending.startedAt)
      && ['submitting', 'submitted', 'unknown'].includes(pending.phase)) {
      const model = typeof pending.model === 'string' && antigravityCreateModelId.test(pending.model) ? pending.model : antigravityDefaultModel;
      return { projectId: value.projectId, pending: { ...pending, model } };
    }
    return { projectId: value.projectId };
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

export function NewAntigravityConversation({ origin, connected, canCreate = true, conversations, channel, onSent, children }: {
  origin: string;
  connected: boolean;
  canCreate?: boolean;
  conversations: AntigravityConversation[];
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
  const [historicalModels, setHistoricalModels] = useState<string[]>();
  const [menu, setMenu] = useState<Awaited<ReturnType<typeof gateway.listAntigravityProjects>>['modelMenu']>();
  const [modelId, setModelId] = useState(selection.pending?.model ?? '');
  const desktop = menu?.models.find(row => row.id === menu.desktopId);
  const available = menu?.models.length ? menu.models :
    [...new Set([antigravityDefaultModel, ...(historicalModels ?? [])])]
      .filter(id => !/^gemini-pro-(?:coordinator|orchestrator)/.test(id))
      .map(id => ({ id, label: antigravityObservedModelLabel(id, []) ?? id }));
  const chosen = modelId || (desktop ? 'follow-desktop' : available[0]?.id ?? antigravityDefaultModel);
  const [error, setError] = useState('');
  const [checking, setChecking] = useState(false);
  const query = useRef<string | undefined>(undefined);
  const mounted = useRef(false);
  const onConfirmed = useRef(onSent);
  onConfirmed.current = onSent;
  const writeApi = useMemo(() => createAntigravityTransport(channel), [channel]);
  const draft = useMemo(() => openCodexDraft(origin, antigravityNewChatId, 'antigravity'), [origin]);
  const current = useSyncExternalStore(draft.subscribe, draft.get);
  const [starterUndo, setStarterUndo] = useState<StarterUndoState>();
  const project = projectList?.find(item => item.id === selection.projectId);

  useEffect(() => {
    if (starterUndo && current.text !== starterUndo.applied) setStarterUndo(undefined);
  }, [current.text, starterUndo]);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    if (!connected || !canCreate) return;
    let active = true;
    let retry = 0;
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
      if (Array.isArray(result.modelMenu?.models)) setMenu(result.modelMenu);
      setProjectList([...items.values()]);
    }).catch(failure => {
      if (!active) return;
      if (isGatewayReadInterrupted(failure)) retry = window.setTimeout(() => setProjectCheck(value => value + 1), 3000);
      else setProjectError(failure?.message || '暂时无法读取 Antigravity 项目。');
    });
    return () => { active = false; window.clearTimeout(retry); };
  }, [canCreate, connected, origin, projectCheck]);

  const modelScanKey = conversations.filter(row => row.hasHistory !== false).slice(0, 12).map(row => row.id).join(',');
  const modelConversations = useRef(conversations);
  modelConversations.current = conversations;
  useEffect(() => {
    if (!connected || !canCreate || !projectList || menu?.models.length) return;
    let active = true;
    setHistoricalModels(undefined);
    void readHistoricalAntigravityModels(origin, modelConversations.current, () => active).then(models => {
      if (active) setHistoricalModels(models);
    });
    return () => { active = false; };
  }, [canCreate, connected, modelScanKey, origin, projectList, menu]);

  const save = useCallback((next: Selection, requirePersistence = false) => {
    try { writeCriticalStorage(antigravityNewChatKey(origin), JSON.stringify(next)); }
    catch { if (requirePersistence) return false; }
    receipt.current = next;
    setSelection(next);
    return true;
  }, [origin]);

  const receive = useCallback((value: unknown) => {
    if (!mounted.current) return false;
    const pending = receipt.current.pending;
    if (!pending || !matchesReceipt(value, pending)) return false;
    const { projectId } = pending;
    if (value.status === 'applied') {
      if (draft.get().text.trim() === pending.text) draft.edit('');
      save({ projectId });
      onConfirmed.current(value.conversationId);
    } else if (value.status === 'state_changed' || value.status === 'failed') {
      save({ projectId });
      setError(value.code === 'project_not_verified' ? '这个项目暂不可选。草稿已保留，请重新选择项目。'
        : 'Antigravity 未能创建对话。草稿已保留。');
    } else if (value.status === 'unknown' && pending.phase !== 'unknown') {
      save({ projectId, pending: { ...pending, phase: 'unknown' } });
    } else if ((value.status === 'pending' || value.status === 'accepted') && pending.phase === 'submitting') {
      save({ projectId, pending: { ...pending, phase: 'submitted' } });
    }
    return true;
  }, [draft, save]);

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
      const result = await writeApi.getAntigravityOperation({ gateway: origin, opId: pending.opId, projectId: pending.projectId });
      if (!receive(result) || Date.now() - pending.startedAt >= operationTimeout) markUnknown(pending.opId);
    } catch {
      if (Date.now() - pending.startedAt >= operationTimeout) markUnknown(pending.opId);
    } finally {
      if (query.current === pending.opId) {
        query.current = undefined;
        if (mounted.current) setChecking(false);
      }
    }
  }, [connected, markUnknown, origin, receive, writeApi]);

  useEffect(() => channel.subscribe(frame => {
    if (frame.type === 'event' && frame.method === 'provider/antigravity/operation/changed') receive(frame.params);
  }, 'antigravity'), [channel, receive]);
  const pendingId = selection.pending?.opId;
  useEffect(() => {
    if (pendingId) void check();
  }, [check, pendingId]);
  useEffect(() => {
    if (!connected || !pendingId || selection.pending?.phase === 'unknown') return;
    const onVisibility = () => { if (!document.hidden) void check(); };
    document.addEventListener('visibilitychange', onVisibility);
    const pollMs = channel.supportsProviderRpc() ? 8_000 : 2_000;
    const timer = setInterval(() => { if (!document.hidden) void check(); }, pollMs);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      clearInterval(timer);
    };
  }, [channel, check, connected, pendingId, selection.pending?.phase]);

  const actions: ChatActions = {
    loadOlder() {}, stop() {}, answer() {},
    selectNextModel: connected && canCreate ? id => {
      if (!receipt.current.pending && (id === '' && desktop || available.some(item => item.id === id))) {
        setModelId(id);
        setError('');
      }
    } : undefined,
    draftChanged: draft.edit,
    refresh() { setProjectCheck(value => value + 1); void check(); },
    async send(text, mode) {
      const value = text.trim();
      const { projectId, pending: previous } = receipt.current;
      if (!connected || !canCreate || mode !== 'idle' || previous || !value || !projectId || project?.id !== projectId) return false;
      if (value.length > maxPrompt || value.includes('\0')) {
        setError('首条消息最多 4,000 字，且不能包含空字符。');
        return false;
      }
      const pending: Pending = { opId: crypto.randomUUID(), projectId, text: value, model: chosen,
        phase: 'submitting', startedAt: Date.now() };
      if (!save({ projectId, pending }, true)) {
        setError('手机无法保存这次操作的记录，请稍后重试。草稿已保留。');
        return false;
      }
      setError('');
      const submitOnce = () => writeApi.createAntigravityConversation({
        gateway: origin, opId: pending.opId, projectId, text: value, model: pending.model,
      });
      let finalError: unknown;
      try {
        const result = await submitOnce();
        if (!receive(result)) markUnknown(pending.opId);
        return false;
      } catch (firstError) {
        finalError = firstError;
        const firstFailure = firstError as AntigravityGatewayError;
        const canRetry = firstFailure?.data?.definite !== true && mounted.current &&
          receipt.current.pending?.opId === pending.opId && receipt.current.pending.phase === 'submitting' &&
          !document.hidden && Date.now() - pending.startedAt < createRetryWindowMs;
        if (canRetry) {
          await new Promise<void>(resolve => window.setTimeout(resolve, createRetryDelayMs));
          if (mounted.current && receipt.current.pending?.opId === pending.opId &&
              receipt.current.pending.phase === 'submitting' && !document.hidden &&
              Date.now() - pending.startedAt < createRetryWindowMs) {
            try {
              const retryResult = await submitOnce();
              if (!receive(retryResult)) markUnknown(pending.opId);
              return false;
            } catch (retryError) {
              finalError = retryError;
            }
          }
        }
      }
      const active = receipt.current.pending;
      if (mounted.current && active?.opId === pending.opId) {
        const failure = finalError as AntigravityGatewayError;
        if (active.phase === 'submitting' && failure?.data?.definite === true && rejectedBeforeCreation.has(failure.code)) {
          save({ projectId });
          setError(failure.message || '暂时无法新建 Antigravity 对话。草稿已保留。');
          if (failure.code === 'project_not_verified') setProjectCheck(value => value + 1);
        } else markUnknown(pending.opId);
      }
      return false;
    },
  };

  const pending = selection.pending;
  const following = (pending?.model ?? chosen) === 'follow-desktop';
  const selectedModel = following ? desktop?.id ?? '' : pending?.model ?? chosen;
  const modelLabel = antigravityObservedModelLabel(selectedModel, available) ?? selectedModel;
  const chat: ChatModel = {
    thread: { id: antigravityNewChatId, agent: 'antigravity',
      ref: { gateway: origin, provider: 'antigravity', conversationId: antigravityNewChatId },
      title: '新对话', project: project?.name, updatedAt: 0, state: 'idle' },
    messages: [], running: false, hasOlder: false, loadingOlder: false, loading: false, requests: [],
    model: modelLabel,
    nextModel: { label: modelLabel, selected: selectedModel,
      following, desktopLabel: desktop?.label,
      options: desktop ? [{ id: '', label: '跟随桌面' }, ...available] : available },
    showUsage: false, ready: connected && canCreate && Boolean(project),
    working: Boolean(pending && pending.phase !== 'unknown'), uncertain: pending?.phase === 'unknown',
    notice: pending?.phase === 'unknown' ? uncertainNotice : pending?.phase === 'submitted' ? '已提交，正在等待原对话创建。'
      : pending ? '正在提交首条消息…' : undefined,
    error: error || projectError, draft: current.text,
    capabilities: { send: true, queue: false, steer: false, stop: false, approve: false },
  };
  const starterDisabled = Boolean(pending);
  const activeStarterUndo = starterUndo && current.text === starterUndo.applied ? starterUndo : undefined;
  const applyStarter = (item: { title: string; prompt: string }) => {
    if (starterDisabled) return;
    const resolved = resolveStarterDraft(draft.get().text, item, antigravityStarterPrompts, activeStarterUndo);
    if (!resolved) return;
    draft.edit(resolved.next);
    setStarterUndo(resolved.undo);
  };
  const undoStarter = () => {
    if (starterDisabled || !activeStarterUndo) return;
    draft.edit(activeStarterUndo.previous);
    setStarterUndo(undefined);
  };
  const intro = <main className="dd-new-chat">
    <div className="dd-new-shell">
      <header className="dd-new-hero">
        <span className="dd-agent-logo dd-new-glyph" data-provider="antigravity" aria-hidden="true"><AgentGlyph agent="antigravity" size={24} /></span>
        <h2>Antigravity</h2>
        <p className="dd-new-sub">选择已启用项目，发首条消息即可创建</p>
      </header>
      <div className="dd-new-project">
        <button type="button" className="dd-model-option dd-picker-trigger" aria-label="选择项目" aria-haspopup="dialog"
          disabled={!connected || !canCreate || Boolean(pending) || !projectList?.length} onClick={() => setShowProjects(true)}>
          <FolderIcon size={16} /><span>{project?.name ?? (!connected || !canCreate || projectList ? '选择项目' : '正在读取项目…')}</span><ChevronDown size={14} />
        </button>
      </div>
      <div className="dd-starter-grid" aria-label="快捷开场">
        {antigravityStarters.map(item => {
          const Icon = item.icon;
          const active = current.text === item.prompt || activeStarterUndo?.title === item.title;
          return <button type="button" key={item.key} className="dd-starter-tile"
            data-active={active ? 'true' : undefined}
            disabled={starterDisabled}
            onClick={() => applyStarter(item)}>
            <span className="dd-starter-head">
              <span className="dd-starter-icon" data-tone={item.tone} aria-hidden="true"><Icon size={14} /></span>
              <strong className="dd-starter-title">{item.title}</strong>
            </span>
            <small className="dd-starter-sub">{item.sub}</small>
          </button>;
        })}
      </div>
      {activeStarterUndo && <div className="dd-starter-undo" role="status">
        <span>{activeStarterUndo.mode === 'append'
          ? `已追加「${activeStarterUndo.title}」，原草稿已保留`
          : `已切换为「${activeStarterUndo.title}」`}</span>
        <button type="button" className="dd-starter-undo-btn" disabled={starterDisabled} onClick={undoStarter}>撤销</button>
      </div>}
      {connected && !canCreate && !pending && <p className="dd-notice dd-new-notice" role="status">电脑暂时无法新建 Antigravity 对话。</p>}
      {projectList?.length === 0 && <p className="dd-notice dd-new-notice" role="status">电脑当前没有可选的 Antigravity 项目。</p>}
      {pending && <div className="dd-new-actions"><button type="button" className="dd-chip" onClick={() => void check()}
        disabled={checking || !connected}>核对创建结果</button></div>}
    </div>
    {showProjects && <ChoiceSheet title="选择项目" onClose={() => setShowProjects(false)}>
      <div className="dd-sheet-group">
        <div className="dd-model-list">
          {projectList?.map(item => <button type="button" className="dd-model-option"
            aria-pressed={item.id === project?.id} key={item.id}
            onClick={() => { save({ projectId: item.id }); setError(''); setShowProjects(false); }}>
            <span className="dd-option-body"><strong>{item.name}</strong></span>
            {item.id === project?.id && <span className="dd-choice-tick" aria-hidden="true">✓</span>}
          </button>)}
        </div>
      </div>
    </ChoiceSheet>}
  </main>;
  return children(chat, actions, intro);
}
