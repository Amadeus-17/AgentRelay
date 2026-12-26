import { writeCriticalStorage } from '../mobile-storage';
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { ChatActionError, createCodexThread, type CodexChannel } from '../codex-channel';
import { openCodexDraft } from '../codex-drafts';
import { discardDraftImages, imageTurnInput, importDraftImages, maxImages } from '../codex-images';
import { useCodexModels } from '../codex-models';
import type { CodexThread } from '../codex-threads';
import { isTaskThread } from '../../../gateway/src/shared/thread-source';
import { ChoiceSheet } from './ChoiceSheet';
import { AgentGlyph, ChevronDown, FileIcon, FolderIcon, ShieldIcon, SparkIcon, TerminalIcon } from './icons';
import type { ChatActions, ChatModel } from './types';
import './new-chat.css';

const codexStarters = [
  {
    key: 'explore',
    tone: 'read',
    icon: FileIcon,
    title: '理解项目',
    sub: '梳理目录结构与核心入口',
    prompt: '请先梳理当前项目的目录结构、技术栈和核心入口文件，简明总结。',
  },
  {
    key: 'debug',
    tone: 'terminal',
    icon: TerminalIcon,
    title: '定位报错',
    sub: '排查日志并给出修复方案',
    prompt: '帮我排查最近的报错或失败测试，定位根因并提出最小修复方案。',
  },
  {
    key: 'build',
    tone: 'edit',
    icon: SparkIcon,
    title: '实现需求',
    sub: '拆解步骤并完成代码改动',
    prompt: '请先阅读相关代码，帮我设计并实现以下需求：\n',
  },
  {
    key: 'review',
    tone: 'plan',
    icon: ShieldIcon,
    title: '代码评审',
    sub: '检查近期改动与潜在风险',
    prompt: '请检查当前工作区改动，指出潜在边界问题、回归风险和改进建议。',
  },
] as const;

export const newChatId = 'deskduo-unsent-chat';

export interface StarterUndoState {
  previous: string;
  applied: string;
  title: string;
  mode: 'append' | 'replace';
}

export function resolveStarterDraft(
  currentText: string,
  starter: { title: string; prompt: string },
  allPrompts: readonly string[],
  activeUndo?: StarterUndoState,
): { next: string; undo?: StarterUndoState } | null {
  if (currentText === starter.prompt) return null;
  if (!currentText.trim()) return { next: starter.prompt };
  if (activeUndo && activeUndo.applied === currentText && activeUndo.mode === 'append') {
    const base = activeUndo.previous;
    const next = `${base.trimEnd()}\n${starter.prompt}`;
    if (next === currentText) return null;
    return { next, undo: { previous: base, applied: next, title: starter.title, mode: 'append' } };
  }
  if (allPrompts.includes(currentText)) {
    return {
      next: starter.prompt,
      undo: { previous: currentText, applied: starter.prompt, title: starter.title, mode: 'replace' },
    };
  }
  const next = `${currentText.trimEnd()}\n${starter.prompt}`;
  return {
    next,
    undo: { previous: currentText, applied: next, title: starter.title, mode: 'append' },
  };
}

const codexStarterPrompts = codexStarters.map(item => item.prompt);

const receiptKey = (origin: string) => 'deskduo:new-chat:' + origin;

function savedThread(origin: string): CodexThread | undefined {
  try {
    const value = JSON.parse(localStorage.getItem(receiptKey(origin)) ?? 'null');
    if (value && typeof value.id === 'string' && /^[A-Za-z0-9_-]{1,180}$/.test(value.id)) return value;
  } catch { /* A draft can still be used without browser storage. */ }
}

function saveThread(origin: string, thread?: CodexThread) {
  try {
    if (thread) writeCriticalStorage(receiptKey(origin), JSON.stringify(thread));
    else localStorage.removeItem(receiptKey(origin));
  } catch { /* The creation receipt is also retained in memory. */ }
}

export function NewConversation({ origin, rows, connected, channel, onSent, children }: {
  origin: string;
  rows: CodexThread[];
  connected: boolean;
  channel: CodexChannel;
  onSent: (thread: CodexThread) => void;
  children: (chat: ChatModel, actions: ChatActions, intro: ReactNode) => ReactNode;
}) {
  const projectList = useMemo(() => {
    const list = new Map<string, { path: string; name: string }>();
    for (const row of rows) {
      if (!row.cwd) continue;
      const key = row.cwd.replace(/[\\/]+$/, '').replace(/\\/g, '/');
      const normalized = /^[A-Za-z]:\//.test(key) ? key.toLowerCase() : key;
      if (!list.has(normalized)) list.set(normalized, { path: row.cwd, name: row.projectName ?? row.cwd });
    }
    return [...list.values()];
  }, [rows]);
  const [project, setProject] = useState<string>();
  const [showProjects, setShowProjects] = useState(false);
  const [created, setCreated] = useState(() => savedThread(origin));
  const receipt = useRef(created);
  const cwd = created ? created.cwd : project ?? projectList[0]?.path;
  const projectName = projectList.find(item => item.path === cwd)?.name || created?.projectName || cwd || '电脑默认目录';
  const settings = useCodexModels(channel, newChatId, connected, { origin, cwd: cwd || undefined, draft: true });
  const draft = useMemo(() => openCodexDraft(origin, newChatId), [origin]);
  const current = useSyncExternalStore(draft.subscribe, draft.get);
  const [starterUndo, setStarterUndo] = useState<StarterUndoState>();
  const [error, setError] = useState('');
  const mounted = useRef(true);
  const online = useRef(connected);
  const onConfirmed = useRef(onSent);
  online.current = connected;
  onConfirmed.current = onSent;
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useEffect(() => {
    if (starterUndo && current.text !== starterUndo.applied) setStarterUndo(undefined);
  }, [current.text, starterUndo]);

  const checkConnection = () => {
    if (!mounted.current || !online.current) throw new ChatActionError('连接或页面已变化，草稿已保留。');
  };
  const actions: ChatActions = {
    loadOlder() {}, stop() {}, answer() {},
    draftChanged: draft.edit,
    removeImage: draft.removeImage,
    acknowledgeDraft() { draft.acknowledge(); setError(''); },
    async addImages(files) {
      const images = await importDraftImages(origin, newChatId, files, maxImages - (draft.get().images?.length ?? 0));
      if (!mounted.current || !draft.addImages(images)) {
        await discardDraftImages(images);
        throw new ChatActionError('草稿已变化，请重新选择图片。');
      }
    },
    async send(text, mode) {
      if (!connected || mode !== 'idle' || draft.get().uncertain || (!text.trim() && !draft.get().images?.length)) return false;
      const operation = draft.begin(text);
      if (!operation) return false;
      setError('');
      try {
        const input = await imageTurnInput(origin, newChatId, text.trim(), draft.get().images ?? []);
        checkConnection();
        let thread = receipt.current;
        if (thread) {
          const result = await channel.rpc<{ thread?: { id: string; status?: { type?: string } } & Parameters<typeof isTaskThread>[0] }>(
            'thread/read', { threadId: thread.id, includeTurns: false });
          if (result.thread?.id !== thread.id || !isTaskThread(result.thread) || result.thread.status?.type !== 'idle') {
            throw new ChatActionError('这条对话已变化。草稿已保留，请在电脑上核对。');
          }
        } else {
          operation.dispatched();
          thread = await createCodexThread(channel, cwd || undefined);
          receipt.current = thread;
          saveThread(origin, thread);
          if (mounted.current) setCreated(thread);
        }
        checkConnection();
        operation.dispatched();
        const result = await channel.rpc<{ turn?: { id?: string } }>('turn/start', {
          threadId: thread.id, input, clientUserMessageId: crypto.randomUUID(), ...settings.turnOverrides,
        }, true);
        if (!result?.turn?.id) throw new ChatActionError('首条消息可能已发出，请核对电脑上的对话。', true);
        operation.confirmed();
        receipt.current = undefined;
        saveThread(origin);
        if (mounted.current) onConfirmed.current(thread);
        return false;
      } catch (failure) {
        if (failure instanceof ChatActionError && failure.uncertain) operation.uncertain();
        if (mounted.current) setError(failure instanceof Error ? failure.message : '暂时无法发送，草稿已保留。');
        return false;
      } finally { operation.finish(); }
    },
  };
  const chat: ChatModel = {
    thread: { id: newChatId, agent: 'codex', ref: { gateway: origin, provider: 'codex', conversationId: newChatId },
      title: '新对话', updatedAt: 0, state: 'idle' },
    messages: [], running: false, hasOlder: false, loadingOlder: false, loading: false, requests: [],
    modelSettings: settings, ready: connected, working: current.working, uncertain: current.uncertain,
    error, draft: current.text, draftImages: current.images, imageOrigin: origin,
    capabilities: { send: true, queue: false, steer: false, stop: false, approve: false },
  };
  const starterDisabled = current.working || current.uncertain;
  const activeStarterUndo = starterUndo && current.text === starterUndo.applied ? starterUndo : undefined;
  const applyStarter = (item: { title: string; prompt: string }) => {
    if (starterDisabled) return;
    const resolved = resolveStarterDraft(draft.get().text, item, codexStarterPrompts, activeStarterUndo);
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
        <span className="dd-agent-logo dd-new-glyph" data-provider="codex" aria-hidden="true"><AgentGlyph agent="codex" size={24} /></span>
        <h2>Codex</h2>
        <p className="dd-new-sub">选好项目目录，发首条消息即可创建</p>
      </header>
      <div className="dd-new-project">
        <button type="button" className="dd-model-option dd-picker-trigger" aria-label="选择项目" aria-haspopup="dialog"
          disabled={current.working || current.uncertain || Boolean(created)} onClick={() => setShowProjects(true)}>
          <FolderIcon size={16} /><span>{projectName}</span><ChevronDown size={14} />
        </button>
        {cwd && projectName !== cwd && <p className="dd-new-path" title={cwd}>{cwd}</p>}
      </div>
      <div className="dd-starter-grid" aria-label="快捷开场">
        {codexStarters.map(item => {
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
    </div>
    {showProjects && <ChoiceSheet title="选择项目" onClose={() => setShowProjects(false)}>
      <div className="dd-sheet-group">
        <div className="dd-model-list">
          {projectList.map(item => <button type="button" className="dd-model-option" aria-pressed={item.path === cwd}
            key={item.path} onClick={() => { setProject(item.path); setShowProjects(false); }}>
            <span className="dd-option-body"><strong>{item.name}</strong><small>{item.path}</small></span>
            {item.path === cwd && <span className="dd-choice-tick" aria-hidden="true">✓</span>}
          </button>)}
          <button type="button" className="dd-model-option" aria-pressed={!cwd}
            onClick={() => { setProject(''); setShowProjects(false); }}>
            <span className="dd-option-body"><strong>电脑默认目录</strong></span>
            {!cwd && <span className="dd-choice-tick" aria-hidden="true">✓</span>}
          </button>
        </div>
      </div>
    </ChoiceSheet>}
  </main>;
  return children(chat, actions, intro);
}
