import { Capacitor } from '@capacitor/core';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ApprovalDock } from '../../../gateway/src/client/components/ApprovalDock';
import { documentAccept } from '../../../gateway/src/shared/document-formats';
import { ChoiceSheet } from './ChoiceSheet';
import { ModelSheet } from './ModelSheet';
import { PageBar } from './PageBar';
import { ThemeToggle } from './ThemeToggle';
import { TextSelectSheet } from './TextSelectSheet';
import { ChatHistory } from './ChatHistory';
import { GatewayRestartBanner } from './GatewayRestartBanner';
import { QuestionCard } from '../../../gateway/src/client/components/QuestionDock';
import { ChatUsage } from './ChatUsage';
import { useVoiceComposer } from './VoiceComposer';
import { DraftImagePreview } from './DraftImages';
import { isCompactCommand } from '../codex-commands';
import { PreviewComposerProvider } from './PreviewComposer';
import { imageLimit } from '../codex-images';
import { conversationKey } from '../conversation-ref';
import { readChatHistoryCache, useChatHistoryCacheWriter } from '../history-cache';
import { buildReferencedConversationsPrompt, flattenReferableConversations } from '../conversation-refs-prompt';
import { gateway, uploadBrowserAttachmentFile, type UploadedFile } from '../gateway';
import { ConversationRefSheet } from './ConversationRefSheet';
import { elapsed, relativeTime } from './format';
import { AgentGlyph, ChevronDown, FileIcon, FolderIcon, HomeIcon, LinkChatIcon, PaperclipIcon, PlusIcon, QueueIcon, SendIcon, ShieldIcon, SidebarIcon, SteerIcon, StopIcon } from './icons';
import type { AgentCardModel, AgentCommand, ChatActions, ChatMessageModel, ChatModel, LinkInfo, QueuedMessageModel, SendMode, ThreadSummaryModel } from './types';
import './chat.css';

function RunningLabel({ hasDraft, agentName, startedAt, compact }: { hasDraft: boolean; agentName: string; startedAt?: number; compact?: boolean }) {
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!startedAt || hasDraft) return;
    const timer = window.setInterval(() => setTick(value => value + 1), 1000);
    return () => window.clearInterval(timer);
  }, [hasDraft, startedAt]);
  return <span className="dd-run-label">{compact ? `运行中${startedAt && !hasDraft ? ` · ${elapsed(startedAt)}` : ''}` :
    hasDraft ? '运行中' : `${agentName} 正在执行${startedAt ? ` · ${elapsed(startedAt)}` : ''}`}</span>;
}

const queueLabels: Record<QueuedMessageModel['status'], string> = {
  submitting: '正在提交排队…',
  queued: '排队中', dispatching: '发送中…', failed: '发送失败',
  accepted: '等待原对话确认',
  unknown: '排队结果待核对',
};

export function QueuedList({ items, actions, report }: {
  items: QueuedMessageModel[]; actions?: ChatActions; report: (error: unknown) => void;
}) {
  const [collapsed, collapse] = useState(false);
  const [editing, edit] = useState('');
  const [text, change] = useState('');
  const [busy, working] = useState(false);
  const ids = items.filter(item => !item.id.startsWith('optimistic-queue:') && (item.status === 'queued' || item.status === 'failed')).map(item => item.id);
  async function run(task: () => Promise<void>) {
    if (busy) return;
    working(true);
    try { await task(); edit(''); }
    catch (error) { report(error); }
    finally { working(false); }
  }
  function move(index: number, offset: number) {
    const next = [...ids];
    next.splice(index + offset, 0, ...next.splice(index, 1));
    void run(() => actions!.reorderQueuedMessages!(next));
  }
  return <section className="dd-queued-message">
    <button type="button" aria-expanded={!collapsed} onClick={() => collapse(!collapsed)}>
      <QueueIcon size={15} />待发队列 · {items.length} 条 <ChevronDown size={14} />
    </button>
    {!collapsed && <div className="dd-queue-scroll">{items.map((item, i) => {
      const n = ids.indexOf(item.id);
      const saveEdit = editing === item.id && n >= 0 && actions?.editQueuedMessage;
      return <div className="dd-queue-row" key={item.id}>
        <div className="dd-queue-head">
          <strong>{i + 1} · {queueLabels[item.status]}</strong>
          {saveEdit ? <fieldset disabled={busy}>
            <button type="button" data-tone="primary" disabled={!text.trim()} onClick={() => void run(() => saveEdit(item.id, text))}>保存</button>
            <button type="button" onClick={() => edit('')}>取消</button>
          </fieldset> : n >= 0 && actions && <fieldset disabled={busy || items.some(row => row.id === editing)}>
            {ids.length > 1 && actions.reorderQueuedMessages && <>
              <button type="button" aria-label="上移" disabled={!n} onClick={() => move(n, -1)}>↑</button>
              <button type="button" aria-label="下移" disabled={n === ids.length - 1} onClick={() => move(n, 1)}>↓</button>
            </>}
            {actions.editQueuedMessage && <button type="button" onClick={() => { edit(item.id); change(item.text ?? ''); }}>编辑</button>}
            {item.status === 'failed' && actions.editQueuedMessage &&
              <button type="button" data-tone="primary" onClick={() => void run(() => actions.editQueuedMessage!(item.id, item.text!))}>重试</button>}
            {actions.deleteQueuedMessage && <button type="button" data-tone="danger" onClick={() => void run(() => actions.deleteQueuedMessage!(item.id))}>删除</button>}
          </fieldset>}
        </div>
        {item.error && <div role="alert">{item.error}</div>}
        {saveEdit ? <textarea aria-label="编辑待发消息" rows={3} value={text} disabled={busy}
          onChange={event => change(event.currentTarget.value)} /> : item.text && <p>{item.text}</p>}
      </div>;
    })}</div>}
  </section>;
}

function Choice({ name, label, disabled, onOpen }: {
  name: '模型' | '推理强度'; label: string; disabled: boolean; onOpen: () => void;
}) {
  const compactLabel = name === '模型' ? label.replace(/^(?:openai\/)?gpt-(?=\d)/i, '') : label.replace(/^推理\s+/, '');
  const kind = name === '模型' ? 'model' : 'effort';
  return <button type="button" className="dd-mini dd-model-control" data-choice={kind}
    disabled={disabled} aria-label={name} aria-haspopup="dialog" title={label} onClick={onOpen}>
    <span>{compactLabel}</span><ChevronDown size={13} />
  </button>;
}

interface ChatProps {
  onSwitchConversation?: (id: string) => void;
  chat: ChatModel;
  actions: ChatActions;
  link: LinkInfo;
  agents: AgentCardModel[];
  threads?: ThreadSummaryModel[];
  onRefreshThreads?: () => void;
  onOpenDrawer: () => void;
  onHome: () => void;
  onNewThread?: () => void;
  intro?: ReactNode;
}

export function Chat(props: ChatProps) {
  return <Conversation key={conversationKey(props.chat.thread.ref)} {...props} />;
}

type OptimisticMessage = ChatMessageModel & { matchText: string; withImages: boolean; existing: Set<string>; expires?: number };

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function appendUploadedFiles(text: string, files: readonly UploadedFile[], agent: ChatModel['thread']['agent']): string {
  if (!files.length) return text;
  const lines = files.map(file => agent === 'claude'
    ? `[Uploaded file from phone, saved on PC at: ${file.wslPath} (Windows: ${file.path})]`
    : `[已从手机上传文件到电脑，文件路径: ${file.path}]`);
  return [text, ...lines].filter(Boolean).join('\n\n');
}

function Conversation({ chat, onSwitchConversation, actions, link, agents, threads, onRefreshThreads, onOpenDrawer, onHome, onNewThread, intro }: ChatProps) {
  const [showSides, setShowSides] = useState(false);
  const [showRefPicker, setShowRefPicker] = useState(false);
  const [selectedRefKeys, setSelectedRefKeys] = useState<string[]>([]);
  const [readAllRefs, setReadAllRefs] = useState(false);
  const [uploadedFiles, setUploadedFiles] = useState<UploadedFile[]>([]);
  const [uploadingFiles, setUploadingFiles] = useState(false);
  const [uploadHint, setUploadHint] = useState('');
  const fileInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!uploadHint) return;
    const timer = window.setTimeout(() => setUploadHint(''), 2800);
    return () => window.clearTimeout(timer);
  }, [uploadHint]);
  const referable = useMemo(
    () => threads ? flattenReferableConversations(threads, intro ? undefined : chat.thread.ref.conversationId) : [],
    [threads, intro, chat.thread.ref.conversationId],
  );
  const selectedRefs = useMemo(() => {
    if (readAllRefs || !selectedRefKeys.length) return [];
    const byKey = new Map(referable.map(item => [item.key, item]));
    return selectedRefKeys.map(k => byKey.get(k)).filter((v): v is NonNullable<typeof v> => Boolean(v));
  }, [referable, selectedRefKeys, readAllRefs]);
  const hasRefs = readAllRefs || selectedRefs.length > 0;
  const pane = chat.thread.agent === 'antigravity' && onSwitchConversation ? chat.sidePane : undefined;
  const sideRunning = pane?.items.some(item => item.status === 'running') ?? false;
  const [draft, setDraft] = useState(chat.draft ?? '');
  const [sending, setSending] = useState<SendMode | 'interrupt' | null>(null);
  const [optimisticMessages, setOptimisticMessages] = useState<OptimisticMessage[]>([]);
  const [unconfirmed, setUnconfirmed] = useState<{ key: string; original: string; imageIds: string[];
    refKeys: string[]; readAll: boolean; files: UploadedFile[];
    feedback?: ReturnType<typeof voice.takeFeedback> }>();
  const nextId = useRef(0);
  const newerText = useRef('');
  const suppressedDraft = useRef<string | undefined>(undefined);
  const [hiddenImageIds, setHiddenImageIds] = useState<string[]>([]);
  const [optimisticQueue, setOptimisticQueue] = useState<QueuedMessageModel[]>([]);
  const queueTail = useRef(Promise.resolve());
  // A queue event can arrive before the HTTP response. Only the FIFO head is on the wire.
  const serverQueue = chat.queuedMessages ?? [];
  const head = optimisticQueue[0];
  const [baseline, setBaseline] = useState<{ id: string; existing: Set<string> }>();
  useLayoutEffect(() => {
    if (head && baseline?.id !== head.id) {
      setBaseline({ id: head.id, existing: new Set(serverQueue.map(row => row.id)) });
    }
  }, [head, baseline, serverQueue]);
  const echoed = head && baseline?.id === head.id && serverQueue.some(row =>
    !baseline.existing.has(row.id) && row.text === head.text);
  const queued = [...serverQueue, ...optimisticQueue.slice(echoed ? 1 : 0)];
  const visible = useMemo(() => {
    if (!optimisticMessages.length) return optimisticMessages;
    const recent = chat.messages.slice(-30);
    const remaining = optimisticMessages.filter(item => {
      const index = recent.findIndex(message => message.kind === 'user'
        && !item.existing.has(message.key) && (message.text.trim() === item.text ||
          item.withImages && (item.matchText ? message.text.trim().startsWith(item.matchText)
            : message.images?.length || /已上传手机图片|Uploaded image from phone/.test(message.text))));
      if (index < 0) return true;
      recent.splice(index, 1);
      return false;
    });
    if (remaining.length === optimisticMessages.length) return optimisticMessages;
    // A single server echo can confirm only one of several identical sends.
    const existing = new Set(chat.messages.slice(-30).map(message => message.key));
    return remaining.map(item => ({ ...item, existing }));
  }, [chat.messages, optimisticMessages]);
  const cachedMessages = useMemo(
    () => (!intro && !chat.messages.length && chat.loading ? readChatHistoryCache(chat.thread.ref) : undefined),
    [intro, chat.messages.length, chat.loading, chat.thread.ref],
  );
  useChatHistoryCacheWriter(intro ? undefined : chat.thread.ref, Boolean(!intro && chat.ready && chat.messages.length > 0), chat.messages);
  const baseMessages = chat.messages.length ? chat.messages : (cachedMessages ?? chat.messages);
  const displayMessages = useMemo(() => visible.length ? [...baseMessages, ...visible] : baseMessages, [baseMessages, visible]);
  useEffect(() => {
    if (visible.length !== optimisticMessages.length) setOptimisticMessages(visible);
    const deadline = Math.min(...visible.map(item => item.expires ?? Infinity));
    if (!Number.isFinite(deadline)) return;
    const timer = window.setTimeout(() => setOptimisticMessages(items =>
      items.filter(item => !item.expires || item.expires > Date.now())), Math.max(0, deadline - Date.now()));
    return () => window.clearTimeout(timer);
  }, [visible, optimisticMessages]);
  const [localError, setLocalError] = useState('');
  const [changedWhileRunning, setChangedWhileRunning] = useState(false);
  const [picker, setPicker] = useState<'model' | 'effort'>();
  const [selectText, setSelectText] = useState<string | null>(null);
  const area = useRef<HTMLTextAreaElement>(null);
  const composer = useRef<HTMLDivElement>(null);
  const [slashOverride, setSlashOverride] = useState<boolean>();
  const caret = useRef<number | undefined>(undefined);
  const imageInput = useRef<HTMLInputElement>(null);
  const [preparingImages, setPreparingImages] = useState(false);
  const agentName = agents.find(agent => agent.id === chat.thread.agent)?.name ?? 'Codex';
  const relayHost = chat.thread.agent !== 'codex';
  const waiting = chat.thread.state === 'waiting';
  const running = chat.running && !(relayHost && waiting);
  const caps = chat.capabilities;
  const maxImages = imageLimit(chat.thread.agent);
  const images = (chat.draftImages ?? []).filter(image => !hiddenImageIds.includes(image.id));
  useEffect(() => {
    setHiddenImageIds(ids => {
      const remaining = ids.filter(id => chat.draftImages?.some(image => image.id === id));
      return remaining.length === ids.length ? ids : remaining;
    });
  }, [chat.draftImages]);
  const hasDraft = draft.trim().length > 0 || images.length > 0 || hasRefs || uploadedFiles.length > 0;
  const connected = link.phase === 'connected';
  const canCompose = Boolean(caps.send || running || waiting || !connected || (chat.ready === false && !intro));
  const canPick = canCompose && !!chat.commands?.length;
  const prefix = /^[/$]\S*$/.test(draft) ? draft.toLowerCase() : '';
  const matches = useMemo(() => {
    const items = chat.commands ?? [];
    if (!prefix || prefix === '/') return items;
    return items.filter(item => item.command.toLowerCase().startsWith(prefix));
  }, [chat.commands, prefix]);
  const showSlash = canPick && (slashOverride ?? (!!prefix && !!matches.length));
  useEffect(() => {
    if (!showSlash || typeof document === 'undefined') return;
    const dismiss = (event: PointerEvent) => {
      if (!composer.current?.contains(event.target as Node)) setSlashOverride(false);
    };
    document.addEventListener('pointerdown', dismiss);
    return () => document.removeEventListener('pointerdown', dismiss);
  }, [showSlash]);

  function changeDraft(text: string) {
    setSlashOverride(undefined);
    newerText.current = text;
    setDraft(text);
    actions.draftChanged?.(text);
  }
  function insertSnippet(snippet: string) {
    const clean = snippet.trim();
    if (!clean) return;
    const next = draft.trim() ? `${draft}\n${clean}` : clean;
    caret.current = next.length;
    changeDraft(next);
    area.current?.focus({ preventScroll: true });
  }
  function insertCommand(item: AgentCommand) {
    const insert = item.insertText ?? item.command + ' ';
    const rest = draft.replace(/^[/$]\S*/, '');
    const suffix = rest !== draft && /\s$/.test(insert) ? rest.replace(/^[ \t]/, '') : rest;
    caret.current = insert.length;
    changeDraft(insert + suffix);
    setSlashOverride(false);
    area.current?.focus({ preventScroll: true });
  }
  // Labels follow the smoothed state; sending and controls still follow the real one.
  const shownLink = link.display ?? link.phase;
  const ready = connected && !link.restarting && (chat.ready ?? !chat.loading);
  const voice = useVoiceComposer(chat.thread.ref, Boolean(ready && canCompose && !sending && !chat.uncertain), draft, changeDraft);
  const working = preparingImages || uploadingFiles || !!sending || chat.working;
  const blocked = !ready || working || !!hiddenImageIds.length || chat.uncertain;
  const queueBlocked = !ready || preparingImages || sending === 'interrupt' || chat.uncertain;
  const stopLabel = chat.stopLabel ?? '停止';
  const waitingNativeStop = waiting && caps.stop && stopLabel === '立即停止';
  const showNativeRequests = Boolean(caps.approve && chat.nativeRequests?.length && actions.respond);
  const directSend = running && caps.send && !caps.queue && !caps.steer;
  const primaryMode: SendMode = !running ? 'idle' : caps.steer ? 'steer' : directSend ? 'idle' : caps.queue ? 'queue' : 'idle';
  const primaryLabel = !hasDraft ? '发送'
    : primaryMode === 'steer' ? chat.steerLabel ?? '立即引导'
    : primaryMode === 'queue' ? '排队发送'
    : directSend ? chat.thread.agent === 'claude' ? '打断并发送' : '发送并继续'
    : '发送';
  const alternatives = [caps.queue && '「排队」', actions.interruptAndSend && '「打断并发送」'].filter(Boolean).join('/');
  const placeholder = running && caps.steer
    ? `运行中，直接发送将${chat.steerLabel ? '使用「' + chat.steerLabel + '」' : '立即插话'}${alternatives ? '，或点上方' + alternatives : ''}…`
    : directSend
    ? chat.thread.agent === 'claude' ? '运行中，输入后发送将终止当前轮并发送新消息…' : '等待中，可直接输入消息发送并继续…'
    : running && caps.queue ? '运行中，发送后将加入待发队列…'
    : caps.send ? '发消息…' : running ? '运行中可先输入草稿，本轮结束后发送…'
    : relayHost && showNativeRequests ? '可先输入草稿，处理上方请求后发送…'
    : waiting ? '等待桌面处理中，可先输入草稿…' : !connected ? '连接恢复中，可先输入草稿…' : '这个对话暂时只能阅读';
  const nativeRequestBlocked = relayHost ? !ready || chat.uncertain : blocked;
  const stopBlocked = chat.stopBlocked === undefined ? (waitingNativeStop ? nativeRequestBlocked : blocked)
    : !ready || sending === 'interrupt' || (!relayHost && !!sending) || chat.stopBlocked;
  const previewRequest = caps.approve && chat.nativeRequests === undefined ? chat.requests[0] : undefined;
  const canSubmit = (mode: SendMode | 'interrupt') => {
    if (!hasDraft) return false;
    if (mode === 'queue') return caps.queue && !queueBlocked;
    if (blocked) return false;
    if (mode === 'interrupt') return running && !!actions.interruptAndSend && !stopBlocked;
    return mode === 'steer' ? caps.steer : caps.send;
  };
  const sendDisabled = !canSubmit(primaryMode);
  const [confirmStop, setConfirmStop] = useState(false);
  const stopAvailable = (running || waitingNativeStop) && caps.stop && !stopBlocked;
  useEffect(() => {
    if (!confirmStop) return;
    if (!stopAvailable) {
      setConfirmStop(false);
      return;
    }
    const timer = window.setTimeout(() => setConfirmStop(false), 4000);
    return () => window.clearTimeout(timer);
  }, [confirmStop, stopAvailable]);
  const settings = chat.modelSettings;
  const modelDisabled = !caps.send || !ready || Boolean(working || chat.uncertain);

  useEffect(() => { if (!running) setChangedWhileRunning(false); }, [running]);

  useEffect(() => {
    if (chat.draft === undefined) return;
    const submitted = suppressedDraft.current;
    if (submitted !== undefined && (chat.draft.trim() === submitted.trim() || !chat.draft)) return;
    setDraft(chat.draft);
  }, [chat.draft]);

  function restore(original: string, imageIds: string[], refKeys?: string[], readAll?: boolean, files?: UploadedFile[]) {
    setHiddenImageIds(ids => ids.filter(id => !imageIds.includes(id)));
    if (refKeys?.length) setSelectedRefKeys(refKeys);
    if (readAll) setReadAllRefs(true);
    if (files?.length) setUploadedFiles(prev => [...files, ...prev]);
    const restored = [original, newerText.current].filter(Boolean).join('\n');
    newerText.current = restored;
    setDraft(restored);
    actions.draftChanged?.(restored);
  }

  // Receipt-driven providers return false and clear their own draft on confirmation.
  useEffect(() => {
    if (!unconfirmed || (chat.working && !chat.sendFailed)) return;
    suppressedDraft.current = undefined;
    setUnconfirmed(undefined);
    const { original, imageIds, key, refKeys, readAll, files } = unconfirmed;
    const retained = original.trim() ? chat.draft?.trim() === original.trim()
      : chat.draftImages?.some(image => imageIds.includes(image.id));
    if (chat.draft === undefined || retained || chat.uncertain || chat.sendFailed) {
      setOptimisticMessages(items => items.filter(item => item.key !== key));
      restore(original, imageIds, refKeys, readAll, files);
      unconfirmed.feedback?.restore();
    } else unconfirmed.feedback?.confirm();
  }, [unconfirmed, chat.working, chat.draft, chat.draftImages, chat.uncertain, chat.sendFailed]);

  useLayoutEffect(() => {
    const el = area.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = Math.min(160, el.scrollHeight) + 'px';
    if (caret.current !== undefined) {
      el.setSelectionRange(caret.current, caret.current);
      caret.current = undefined;
    }
  }, [draft, showSlash]);

  const report = actions.reportError ?? ((error: unknown) => {
    setLocalError(error instanceof Error ? error.message : '暂时无法完成此操作。');
  });

  const submit = async (mode: SendMode | 'interrupt'): Promise<boolean> => {
    const rawText = draft.trim();
    if (!canSubmit(mode)) return false;
    const refKeysSnapshot = [...selectedRefKeys];
    const readAllSnapshot = readAllRefs;
    const filesSnapshot = [...uploadedFiles];
    const withRefs = hasRefs
      ? buildReferencedConversationsPrompt({
          userText: rawText,
          selected: selectedRefs,
          readAll: readAllRefs,
          maxChars: intro && chat.thread.agent === 'antigravity' ? 3800 : 12000,
        })
      : rawText;
    const text = appendUploadedFiles(withRefs, filesSnapshot, chat.thread.agent);
    const feedback = voice.takeFeedback(rawText);
    actions.firstSendFeedback?.(feedback?.confirm);
    setConfirmStop(false);
    setLocalError('');
    const imageIds = images.map(image => image.id);
    const label = images.length ? [text, '[图片 ×' + images.length + ']'].filter(Boolean).join('\n') : text;
    newerText.current = '';
    setSlashOverride(undefined);
    setDraft('');
    setSelectedRefKeys([]);
    setReadAllRefs(false);
    setUploadedFiles([]);
    if (imageIds.length) setHiddenImageIds(ids => [...ids, ...imageIds]);
    if (mode === 'queue') {
      const id = 'optimistic-queue:' + ++nextId.current;
      actions.draftChanged?.('');
      setOptimisticQueue(items => [...items, { id, text: label, status: 'queued' }]);
      queueTail.current = queueTail.current.then(async () => {
        try {
          if (await actions.send(text, 'queue', imageIds)) feedback?.confirm();
        } catch (error) {
          feedback?.restore();
          restore(draft, imageIds, refKeysSnapshot, readAllSnapshot, filesSnapshot);
          report(error);
        } finally {
          setOptimisticQueue(items => items.filter(item => item.id !== id));
        }
      });
      return true;
    }

    setSending(mode);
    suppressedDraft.current = draft;
    const key = 'optimistic:' + ++nextId.current;
    const existing = new Set(chat.messages.slice(-30).map(message => message.key));
    const item = { key, kind: 'user' as const, text: label, matchText: text, withImages: !!images.length, at: Date.now(), existing };
    // When externalEcho is wired (e.g. CodexEchoes keyed by clientUserMessageId), skip duplicate optimistic bubbles.
    if (!chat.externalEcho && (chat.thread.agent !== 'codex' || !isCompactCommand(text, mode === 'interrupt' ? 'idle' : mode, imageIds.length))) {
      setOptimisticMessages(items => [...items, item]);
    }
    try {
      const ok = mode === 'interrupt' ? await actions.interruptAndSend!(text) : await actions.send(text, mode);
      if (!ok) setUnconfirmed({ key, original: draft, imageIds, refKeys: refKeysSnapshot, readAll: readAllSnapshot, files: filesSnapshot, feedback });
      else { suppressedDraft.current = undefined; feedback?.confirm(); }
      const expires = Date.now() + 65_000;
      setOptimisticMessages(items => items.map(item => item.key === key ? { ...item, expires } : item));
      return true;
    } catch (error) {
      suppressedDraft.current = undefined;
      feedback?.restore();
      setOptimisticMessages(items => items.filter(item => item.key !== key));
      restore(draft, imageIds, refKeysSnapshot, readAllSnapshot, filesSnapshot);
      report(error);
      return false;
    } finally {
      setSending(null);
    }
  };

  return <div className="dd-chat">
    {intro ? <PageBar title="新对话" backLabel="回到工作台" onBack={onHome} actions={
      <button type="button" className="dd-icon-btn" aria-label="全部对话" onClick={onOpenDrawer}><SidebarIcon size={20} /></button>
    } /> : <div className="dd-chat-top">
      <button type="button" className="dd-icon-btn" aria-label="全部对话" onClick={onOpenDrawer}><SidebarIcon /></button>
      <div className="dd-agent-switch" aria-label={agentName}>
        <span className="dd-icon-btn" data-active="true"><AgentGlyph agent={chat.thread.agent} /></span>
      </div>
      <span className="dd-spacer" />
      {pane?.isSide && pane.parentId && <button type="button" className="dd-side-toggle"
        onClick={() => onSwitchConversation?.(pane.parentId!)}>← 主对话</button>}
      {pane && pane.items.length > (pane.isSide ? 1 : 0) && <button type="button" className="dd-side-toggle"
        data-running={sideRunning ? 'true' : undefined} aria-label="侧边对话" aria-description={sideRunning ? '运行中' : undefined}
        onClick={() => pane.items.length === 1 ? onSwitchConversation?.(pane.items[0].id) : setShowSides(true)}>
        {sideRunning && <span className="dd-dot" data-state="running" />}侧边 ({pane.items.length})
      </button>}
      <ThemeToggle />
      {onNewThread && <button type="button" className="dd-icon-btn" aria-label="新对话" onClick={onNewThread}><PlusIcon /></button>}
      <button type="button" className="dd-icon-btn" aria-label="回到工作台" onClick={onHome}><HomeIcon /></button>
    </div>}
    <div className="dd-crumb">
      <span className="dd-crumb-path" role={intro ? undefined : 'heading'} aria-level={intro ? undefined : 1}
        aria-label={intro ? undefined : [chat.thread.project, chat.thread.title, '会话 ID ' + chat.thread.ref.conversationId].filter(Boolean).join(' · ')}>
        <span className="dd-crumb-context">{intro ? <AgentGlyph agent={chat.thread.agent} size={15} /> : <FolderIcon size={15} />}
          {intro ? <b>{agentName}</b> : <span>{chat.thread.project || agentName}</span>}</span>
        {!intro && <b>{chat.thread.title}</b>}
      </span>
      <span className="dd-pill"><span className="dd-dot" data-state={shownLink} />{shownLink === 'connected' ? (link.via ?? '已连接')
        : shownLink === 'reconnecting' ? '重新连接中' : shownLink === 'offline' ? '已断开' : '连接中'}</span>
    </div>

    {pane?.isSide && <div className="dd-side-origin">侧边对话 · 来自 {pane.parentTitle || '主对话'}</div>}
    <GatewayRestartBanner phase={link.restarting} />
    {intro ?? (chat.error && !chat.ready && !chat.messages.length ? <div className="dd-chat-scroll" /> :
      <PreviewComposerProvider value={{
        draft,
        onDraftChange: changeDraft,
        onVoiceEdited: voice.edited,
        onSend: () => submit(primaryMode),
        canCompose,
        sendDisabled: Boolean(sendDisabled),
        primaryLabel,
        placeholder,
        running,
        error: chat.error || localError || undefined,
        notice: chat.uncertain ? (chat.notice || '上次操作尚未确认，草稿已保留。') : undefined,
        voiceBar: voice.bar,
        voiceMic: voice.mic,
      }}>
        <ChatHistory conversationRef={chat.thread.ref} cwd={chat.thread.cwd} messages={displayMessages} agent={chat.thread.agent} agentName={agentName}
          hasOlder={chat.hasOlder} loadingOlder={chat.loadingOlder} loading={chat.loading} ready={chat.ready ?? !chat.loading}
          loadOlder={actions.loadOlder} loadDetails={actions.loadDetails}
          onSelectText={setSelectText} onInsertDraft={canCompose ? insertSnippet : undefined} />
      </PreviewComposerProvider>)}
    {selectText !== null && <TextSelectSheet text={selectText} onClose={() => setSelectText(null)}
      onInsertDraft={canCompose ? snippet => { insertSnippet(snippet); setSelectText(null); } : undefined} />}

    <div className="dd-dock">
      {(chat.error || localError) && <p className="dd-notice" data-tone="error" role="alert">{chat.error || localError}</p>}
      {chat.error && !chat.ready && connected && actions.refresh && <button type="button" className="dd-chip" onClick={actions.refresh}>重新读取</button>}
      {chat.uncertain && <div className="dd-draft-confirm">
        <p className="dd-notice">{chat.notice || '上次操作的结果还没确认，草稿已保留。请先在电脑上核对。'}</p>
        {actions.acknowledgeDraft && (!intro && hasDraft ? <>
          <button type="button" className="dd-chip" disabled={working} onClick={() => {
            actions.acknowledgeDraft?.(true);
            setDraft('');
            newerText.current = '';
            setHiddenImageIds([]);
          }}>电脑已显示，清空草稿</button>
          <button type="button" className="dd-chip" disabled={working}
            onClick={() => actions.acknowledgeDraft?.(false)}>电脑未显示，保留草稿</button>
        </> : <button type="button" className="dd-chip" disabled={working} onClick={() => actions.acknowledgeDraft?.(false)}>
          {intro && chat.thread.agent === 'antigravity' ? '清除重开' : '我已在电脑上核对'}
        </button>)}
      </div>}
      {!chat.error && !localError && !chat.uncertain && chat.notice && <p className="dd-notice" role="status">{chat.notice}</p>}
      {caps.send && actions.answerAsyncQuestion && Boolean(chat.asyncQuestions?.length) &&
        <div className="dd-chat-native-requests"><section className="approval-dock" aria-label="等待回答的问题">
          {chat.asyncQuestions!.map(group => <div key={group.id} id={'dd-question-' + group.id} tabIndex={-1}>
            <QuestionCard group={group} disabled={Boolean(blocked)}
              onSubmit={text => actions.answerAsyncQuestion!(group, text)}
              onSkip={actions.skipAsyncQuestion ? () => actions.skipAsyncQuestion!(group) : undefined}
              onError={report} />
          </div>)}
        </section></div>}
      {showNativeRequests && <fieldset className="dd-chat-native-requests" disabled={nativeRequestBlocked}>
        <ApprovalDock agentName={agentName} singleRequestDecisions={relayHost} requests={chat.nativeRequests!}
          onRespond={(request, result) => actions.respond!(request.requestId, result)} onError={report} />
      </fieldset>}
      {relayHost && waiting && !showNativeRequests &&
        <div className="dd-approval" role="status"><h4><ShieldIcon size={17} />等待桌面处理</h4>
          {chat.waitingDetail && <pre>{chat.waitingDetail}</pre>}
          <p className="dd-desktop-action">请在电脑上的 {agentName} 处理。</p>
        </div>}
      {previewRequest && <div className="dd-approval" role="alertdialog" aria-label="需要你的批准">
        <h4><ShieldIcon size={17} />{previewRequest.title}</h4>
        {previewRequest.detail && <pre>{previewRequest.detail}</pre>}
        {(previewRequest.kind === 'command' || previewRequest.kind === 'file') && <div className="dd-approval-actions">
          <button type="button" disabled={blocked} onClick={() => actions.answer(previewRequest.id, false)}>拒绝</button>
          <button type="button" className="dd-allow" disabled={blocked} onClick={() => actions.answer(previewRequest.id, true)}>允许</button>
        </div>}
      </div>}
      {(running || waitingNativeStop) && <div className="dd-run">
        {running && <>
          <span className="dd-dot" data-state="running" />
          <RunningLabel hasDraft={hasDraft} agentName={agentName} compact={relayHost}
            startedAt={!connected && relayHost ? undefined : chat.runningSince} />
          <span className="dd-spacer" />
        </>}
        <span className="dd-run-actions">
          {running && hasDraft && <>
            {caps.queue && <button type="button" className="dd-chip" disabled={queueBlocked} onClick={() => void submit('queue')}><QueueIcon size={15} />排队</button>}
            {caps.steer && <button type="button" className="dd-chip" data-tone="primary" disabled={blocked} onClick={() => void submit('steer')}><SteerIcon size={15} />{chat.steerLabel ?? '立即插话'}</button>}
            {actions.interruptAndSend && <button type="button" className="dd-chip" data-tone="interrupt"
              disabled={blocked || stopBlocked} onClick={() => void submit('interrupt')}>打断并发送</button>}
          </>}
          {caps.stop && <button type="button" className="dd-chip" data-tone="stop"
            disabled={stopBlocked} data-confirm={confirmStop} aria-label={confirmStop ? '确认' + stopLabel : stopLabel}
            onClick={() => {
              if (!stopAvailable) return;
              setConfirmStop(!confirmStop);
              if (confirmStop) actions.stop();
            }}><StopIcon size={14} />{confirmStop ? '确认停止？' : stopLabel}</button>}
        </span>
      </div>}
      {connected && running && chat.runningStep && <div className="dd-run-step" role="status" aria-label="当前步骤">
        <strong>{chat.runningStep.label}</strong>{chat.runningStep.detail && <span>{chat.runningStep.detail}</span>}
      </div>}
      {connected && chat.stopHint && <p className="dd-notice" role="status">{chat.stopHint}</p>}
      {!!queued.length && <QueuedList items={queued} actions={actions} report={report} />}
      {chat.pendingQueue && <QueuedList items={[chat.pendingQueue]} report={report} />}
      {settings?.error && caps.send && <div className="dd-model-error" role="status">
        <span>{settings.error}</span><button type="button" className="dd-detail-retry" onClick={settings.reload}>重试</button>
      </div>}
      {settings && !settings.error && caps.send && (settings.effortHint || (changedWhileRunning && running)) &&
        <div className="dd-model-error" role="status">
          {settings.effortHint ?? '所选设置将在下一次直接发送时生效。'}
        </div>}
      <div className="dd-composer" ref={composer} onKeyDown={event => {
        if (showSlash && event.key === 'Escape') { event.stopPropagation(); setSlashOverride(false); }
      }}>
        {showSlash && <div className="dd-slash-menu" role="group" aria-label="可用指令与技能">
          {(matches.length ? matches : chat.commands!).map(item =>
            <button type="button" className="dd-slash-item" key={item.command} title={item.label}
              onMouseDown={event => event.preventDefault()} onClick={() => insertCommand(item)}>
              <code>{item.command}</code>
              <small>{item.kind === 'skill' ? 'Skill' : '指令'}</small>
              <span>{item.description}</span>
            </button>)}
        </div>}
        {images.length > 0 && chat.imageOrigin && <div className="dd-draft-images" aria-label="待发送的图片">
          {images.map(image => <DraftImagePreview key={image.id} image={image} provider={chat.thread.agent} origin={chat.imageOrigin!} threadId={chat.thread.id}
            disabled={Boolean(working || chat.uncertain)} remove={() => actions.removeImage?.(image.id)} />)}
        </div>}
        {images.length > 0 && <small className="dd-image-hint">大图或多图会按需等比压缩</small>}
        {preparingImages && <small role="status">正在准备图片…</small>}
        {uploadingFiles && <small role="status">正在上传文件到电脑…</small>}
        {uploadHint && <small className="dd-image-hint" role="status">{uploadHint}</small>}
        {uploadedFiles.length > 0 && <div className="dd-ref-strip" aria-label="已上传到电脑的文件">
          {uploadedFiles.map(file => {
            const pcPath = chat.thread.agent === 'claude' ? file.wslPath : file.path;
            return <span className="dd-ref-pill" key={file.id}>
              <button type="button" className="dd-ref-pill-body" title={pcPath} onClick={() => {
                void navigator.clipboard?.writeText(pcPath).then(
                  () => setUploadHint(`已复制电脑路径：${file.name}`),
                  () => setUploadHint(`已传至电脑：${pcPath}`),
                );
              }}>
                <FileIcon size={12} />
                <span>{file.name} · {formatFileSize(file.size)}</span>
              </button>
              <button type="button" className="dd-ref-pill-x" aria-label={'移除 ' + file.name}
                onClick={() => setUploadedFiles(list => list.filter(item => item.id !== file.id))}>×</button>
            </span>;
          })}
        </div>}
        {hasRefs && <div className="dd-ref-strip" aria-label="已引用要读取的历史对话">
          {readAllRefs ? (
            <span className="dd-ref-pill" data-all="true">
              <button type="button" className="dd-ref-pill-body" onClick={() => setShowRefPicker(true)}>
                <LinkChatIcon size={13} /> 读取全部近期对话 · cross-session-synthesis
              </button>
              <button type="button" className="dd-ref-pill-x" aria-label="取消读取全部" onClick={() => setReadAllRefs(false)}>×</button>
            </span>
          ) : selectedRefs.map(item => (
            <span className="dd-ref-pill" key={item.key}>
              <button type="button" className="dd-ref-pill-body" onClick={() => setShowRefPicker(true)}>
                <AgentGlyph agent={item.agent} size={12} />
                <span>{item.title}</span>
              </button>
              <button type="button" className="dd-ref-pill-x" aria-label={'移除 ' + item.title}
                onClick={() => setSelectedRefKeys(keys => keys.filter(k => k !== item.key))}>×</button>
            </span>
          ))}
        </div>}
        {voice.bar}
        <textarea ref={area} rows={1} value={draft}
          placeholder={placeholder}
          onCompositionStart={event => voice.edited(event.currentTarget.value)}
          disabled={!canCompose} onChange={event => {
            voice.edited(event.currentTarget.value);
            changeDraft(event.currentTarget.value);
          }} />
        {(settings || chat.permissionSettings || chat.thread.agent === 'antigravity' || (relayHost && !intro) || chat.model || chat.effort) && <div className="dd-composer-model-row">
          {settings ? <>
            <Choice name="模型" label={settings.modelLabel} disabled={Boolean(modelDisabled || settings.models.length < 2)}
              onOpen={() => setPicker('model')} />
            {settings.efforts.length >= 2 && <Choice name="推理强度" label={settings.effortLabel} disabled={modelDisabled}
              onOpen={() => setPicker('effort')} />}
            {settings.speedLabel && <button type="button" className="dd-mini dd-model-control" data-choice="speed"
              data-fast={settings.speedLabel === '快速' || undefined}
              disabled={modelDisabled} aria-label="响应速度" aria-haspopup="dialog"
              title={'响应速度：' + settings.speedLabel} onClick={() => setPicker('model')}>
              <span>{settings.speedLabel}</span>
            </button>}
          </> : <>
            {relayHost && !intro ? <span className="dd-mini dd-observed-model"
                title={chat.model ?? '模型未知'}>
                <span>{chat.model ?? '模型未知'}</span>
              </span> : chat.model && <span className="dd-mini dd-observed-model" title={chat.model}><span>{chat.model}</span></span>}
            {chat.effort && <span className="dd-mini dd-observed-effort"><span>{chat.effort}</span></span>}
          </>}
          {(chat.permissionSettings || chat.thread.agent === 'antigravity') &&
            <PermissionButton chat={chat} blocked={modelDisabled || chat.running || chat.thread.state === 'waiting' ||
              !!chat.requests.length || !!chat.nativeRequests?.length} />}
        </div>}
        <div className="dd-composer-row">
          {actions.addImages && <>
            <input ref={imageInput} type="file" accept="image/*" multiple hidden onChange={async event => {
              const files = Array.from(event.currentTarget.files ?? []);
              event.currentTarget.value = '';
              if (!files.length) return;
              setLocalError('');
              setPreparingImages(true);
              try { await actions.addImages!(files); }
              catch (error) { setLocalError(error instanceof Error ? error.message : '无法保存图片草稿，请重新选择。'); }
              finally { setPreparingImages(false); }
            }} />
            <button type="button" className="dd-round dd-attach-image" aria-label="添加图片" title="添加图片"
              disabled={!canCompose || working || !!hiddenImageIds.length || chat.uncertain || images.length >= maxImages}
              onClick={() => imageInput.current?.click()}><PlusIcon size={16} /></button>
          </>}
          {chat.imageOrigin && canCompose && <>
            <input ref={fileInput} type="file" accept={documentAccept} multiple hidden onChange={async event => {
              const picked = Array.from(event.currentTarget.files ?? []);
              event.currentTarget.value = '';
              if (!picked.length || !chat.imageOrigin) return;
              setLocalError('');
              setUploadingFiles(true);
              try {
                const results: UploadedFile[] = [];
                for (const file of picked.slice(0, 10)) {
                  results.push(await uploadBrowserAttachmentFile(chat.imageOrigin, file));
                }
                if (results.length) {
                  setUploadedFiles(prev => [...prev, ...results]);
                  setUploadHint(`已上传 ${results.length} 个文件到电脑，可直接发送或点标签复制路径`);
                }
              } catch (error) {
                setLocalError(error instanceof Error ? error.message : '文件上传失败，请重试。');
              } finally {
                setUploadingFiles(false);
              }
            }} />
            <button type="button" className="dd-mini dd-upload-file" aria-label="上传文件到电脑"
              title="选择 PDF / Word / Excel / PPT / 图片 / 代码上传到电脑"
              disabled={!connected || working || chat.uncertain}
              onClick={async () => {
                if (!chat.imageOrigin) return;
                if (!Capacitor.isNativePlatform()) {
                  fileInput.current?.click();
                  return;
                }
                setLocalError('');
                setUploadingFiles(true);
                try {
                  const res = await gateway.pickAndUploadFiles({ gateway: chat.imageOrigin });
                  if (!res.cancelled && res.files?.length) {
                    setUploadedFiles(prev => [...prev, ...res.files]);
                    setUploadHint(`已上传 ${res.files.length} 个文件到电脑，可直接发送或点标签复制路径`);
                  }
                } catch (error) {
                  setLocalError(error instanceof Error ? error.message : '文件上传失败，请重试。');
                } finally {
                  setUploadingFiles(false);
                }
              }}><PaperclipIcon size={15} /></button>
          </>}
          {canPick && <button type="button" className="dd-mini dd-slash-trigger" aria-label="指令与技能"
            aria-expanded={showSlash} onClick={() => setSlashOverride(!showSlash)}>/</button>}
          {threads && canCompose && <button type="button" className="dd-mini dd-ref-trigger"
            aria-label="引用历史对话" title="选择要读取的历史对话（自动调用 cross-session-synthesis）"
            data-active={hasRefs ? 'true' : undefined}
            disabled={Boolean(working || chat.uncertain)}
            onClick={() => setShowRefPicker(true)}>
            <LinkChatIcon size={15} />
            {readAllRefs ? <span>全部</span> : selectedRefs.length > 0 ? <span>{selectedRefs.length}</span> : null}
          </button>}
          <span className="dd-spacer" />
          {voice.mic}
          {(!running && caps.send || running && (caps.stop || caps.queue || caps.steer || directSend)) && <button type="button" className="dd-send" aria-label={primaryLabel}
            data-ready={hasDraft && !sendDisabled}
            disabled={Boolean(sendDisabled)}
            onClick={() => void submit(primaryMode)}>
            <SendIcon size={18} />
          </button>}
        </div>
        {chat.showUsage !== false && <ChatUsage usage={chat.contextUsage} provider={chat.thread.agent} invocation={chat.lastInvocation}
            model={chat.usageModel} tokensPerSecond={chat.tokensPerSecond} accountQuota={chat.accountQuota} account={agents.find(agent => agent.id === chat.thread.agent)} />}
      </div>
    </div>
    {showSides && pane && <ChoiceSheet title="侧边对话" onClose={() => setShowSides(false)}>
      <div className="dd-model-list">
        {pane.items.map(item => <button type="button" className="dd-model-option" key={item.id}
          aria-pressed={item.id === chat.thread.id} onClick={() => {
            setShowSides(false);
            onSwitchConversation?.(item.id);
          }}>
          <span><strong>{item.title}</strong><small className="dd-side-status">
            {(item.status === 'running' || item.status === 'waiting') && <span className="dd-dot" data-state={item.status} />}
            {item.status === 'running' ? '运行中' : item.status === 'waiting' ? '等你处理' : '空闲'}
            {' · '}{relativeTime(Date.parse(item.updatedAt))}
          </small></span>
          {item.id === chat.thread.id && <span aria-hidden="true" className="dd-choice-tick">✓</span>}
        </button>)}
      </div>
    </ChoiceSheet>}
    {showRefPicker && threads && <ConversationRefSheet
      items={referable}
      selectedKeys={selectedRefKeys}
      readAll={readAllRefs}
      onApply={({ keys, readAll }) => { setSelectedRefKeys(keys); setReadAllRefs(readAll); }}
      onRefresh={onRefreshThreads}
      onClose={() => setShowRefPicker(false)}
    />}
    {picker && settings && <ModelSheet settings={settings} focus={picker}
      onChanged={() => setChangedWhileRunning(running)} onClose={() => setPicker(undefined)} />}
  </div>;
}

export function PermissionButton({ chat, blocked }: { chat: ChatModel; blocked: boolean }) {
  const [open, show] = useState(false);
  const [confirming, confirm] = useState(false);
  const [pending, wait] = useState(false);
  const [error, report] = useState('');
  const settings = chat.permissionSettings;
  const disabled = blocked || !settings || settings.disabled || pending;
  const close = () => { show(false); confirm(false); report(''); };
  const apply = async (value: string) => {
    if (!settings || disabled || !settings.options.some(item => item.value === value)) return;
    if (value === ':danger-full-access' && !confirming) { confirm(true); return; }
    wait(true);
    try { await settings.select(value); close(); }
    catch (e) { report(e instanceof Error ? e.message : '未确认修改结果，请刷新对话。'); confirm(false); }
    finally { wait(false); }
  };
  const label = settings?.label ?? '桌面管理';
  return <>
    <button type="button" className="dd-mini dd-model-control" data-choice="permission"
      aria-haspopup="dialog" aria-label={'权限 · ' + label} onClick={() => show(true)}>
      <svg width="15" height="16" viewBox="0 0 18 20" aria-hidden="true">
        <path d="M9 1.5 16 4v5q0 6-7 9.5Q2 15 2 9V4Z" fill="none" stroke="currentColor" strokeWidth="1.6" />
      </svg><span>{label}</span>
    </button>
    {open && <ChoiceSheet title={confirming ? '确认开启完全访问？' : '对话权限'} onClose={close}>
      <div className="dd-model-list">
        {confirming ? <>
          <p>允许访问主机文件和执行命令，不再逐次审批。仅对当前对话生效。</p>
          <button type="button" className="dd-secondary" onClick={() => confirm(false)}>取消</button>
          <button type="button" className="dd-primary" disabled={disabled}
            onClick={() => void apply(':danger-full-access')}>确认开启完全访问</button>
        </> : <>
          <p>{settings?.note ?? '桌面管理 · 支持手机端逐项审批'}</p>
          {settings && blocked && <small>请等待连接、当前任务和待审批事项完成。</small>}
          {settings?.options.map(item => <button key={item.value} type="button" className="dd-model-option"
            disabled={disabled || settings.value === item.value} aria-pressed={settings.value === item.value}
            onClick={() => void apply(item.value)}>
            <span><strong>{item.label}</strong>{item.description && <small>{item.description}</small>}</span>
            {settings.value === item.value && <span className="dd-choice-tick">✓</span>}
          </button>)}
        </>}
        {error && <p role="alert">{error}</p>}
      </div>
    </ChoiceSheet>}
  </>;
}
