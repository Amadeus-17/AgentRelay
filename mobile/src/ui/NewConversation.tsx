import { permissionProfileUpdate } from '../../../gateway/src/shared/permissions';
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { ChatActionError, createCodexThread, type CodexChannel } from '../codex-channel';
import { openCodexDraft } from '../codex-drafts';
import { discardDraftImages, imageTurnInput, importDraftImages, maxImages } from '../codex-images';
import { isCompactCommand, useCodexCommands } from '../codex-commands';
import { useCodexModels } from '../codex-models';
import type { CodexThread } from '../codex-threads';
import { isTaskThread } from '../../../gateway/src/shared/thread-source';
import { ChoiceSheet } from './ChoiceSheet';
import { ChevronDown, FolderIcon } from './icons';
import type { ChatActions, ChatModel } from './types';

export const newChatId = 'deskduo-unsent-chat';

const receiptKey = (origin: string) => 'deskduo:new-chat:' + origin;

function savedThread(origin: string): CodexThread | undefined {
  try {
    const value = JSON.parse(localStorage.getItem(receiptKey(origin)) ?? 'null');
    if (value && typeof value.id === 'string' && /^[A-Za-z0-9_-]{1,180}$/.test(value.id)) return value;
  } catch { /* A draft can still be used without browser storage. */ }
}

function saveThread(origin: string, thread?: CodexThread) {
  try {
    if (thread) localStorage.setItem(receiptKey(origin), JSON.stringify(thread));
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
  const commands = useCodexCommands(channel, connected, cwd || undefined);
  const settings = useCodexModels(channel, newChatId, connected, { origin, cwd: cwd || undefined, draft: true });
  const draft = useMemo(() => openCodexDraft(origin, newChatId), [origin]);
  const current = useSyncExternalStore(draft.subscribe, draft.get);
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

  const checkConnection = () => {
    if (!mounted.current || !online.current) throw new ChatActionError('连接或页面已变化，草稿已保留。');
  };
  const actions: ChatActions = {
    loadOlder() {}, stop() {}, answer() {},
    draftChanged: draft.edit,
    removeImage: draft.removeImage,
    acknowledgeDraft() {
      draft.acknowledge();
      receipt.current = undefined;
      saveThread(origin);
      setCreated(undefined);
      setError('');
    },
    async addImages(files) {
      const images = await importDraftImages(origin, newChatId, files, maxImages - (draft.get().images?.length ?? 0));
      if (!mounted.current || !draft.addImages(images)) {
        await discardDraftImages(images);
        throw new ChatActionError('草稿已变化，请重新选择图片。');
      }
    },
    async send(text, mode) {
      if (!connected || mode !== 'idle' || draft.get().uncertain || (!text.trim() && !draft.get().images?.length)) return false;
      if (isCompactCommand(text, mode, draft.get().images?.length ?? 0)) {
        setError('新对话暂无可压缩的上下文，请先打开已有对话。');
        return false;
      }
      const rawDraft = draft.get().text;
      const operation = draft.begin(rawDraft || text);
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
          thread = await createCodexThread(channel, cwd || undefined, settings.permissionOverride);
          receipt.current = thread;
          saveThread(origin, thread);
          if (mounted.current) setCreated(thread);
        }
        checkConnection();
        operation.dispatched();
        const result = await channel.rpc<{ turn?: { id?: string } }>('turn/start', {
          threadId: thread.id, input, clientUserMessageId: crypto.randomUUID(), ...settings.turnOverrides,
          ...(settings.permissionOverride ? permissionProfileUpdate(settings.permissionOverride) : {}),
        }, true);
        if (!result?.turn?.id) throw new ChatActionError('首条消息可能已发出，请核对电脑上的对话。', true);
        operation.confirmed();
        receipt.current = undefined;
        saveThread(origin);
        if (mounted.current) onConfirmed.current(thread);
        return true;
      } catch (failure) {
        if (failure instanceof ChatActionError && failure.uncertain) operation.uncertain();
        if (mounted.current) setError(failure instanceof Error ? failure.message : '暂时无法发送，草稿已保留。');
        return false;
      } finally { operation.finish(); }
    },
  };
  const chat: ChatModel = {
    commands,
    thread: { id: newChatId, agent: 'codex', ref: { gateway: origin, provider: 'codex', conversationId: newChatId },
      title: '新对话', updatedAt: 0, state: 'idle' },
    messages: [], running: false, hasOlder: false, loadingOlder: false, loading: false, requests: [],
    permissionSettings: settings.permissionSettings, modelSettings: settings, ready: connected, working: current.working, uncertain: current.uncertain,
    error, draft: current.text, draftImages: current.images, imageOrigin: origin,
    capabilities: { send: true, queue: false, steer: false, stop: false, approve: false },
  };
  const intro = <main className="dd-new-chat">
    <section>
      <p className="dd-new-label">项目</p>
      <button type="button" className="dd-model-option" aria-label="选择项目" aria-haspopup="dialog"
        disabled={current.working || current.uncertain || Boolean(created)} onClick={() => setShowProjects(true)}>
        <FolderIcon size={18} /><span>{projectName}</span><ChevronDown size={14} />
      </button>
    </section>
    {showProjects && <ChoiceSheet title="选择项目" onClose={() => setShowProjects(false)}>
      <div className="dd-model-list">
        {projectList.map(item => <button type="button" className="dd-model-option" aria-pressed={item.path === cwd}
          key={item.path} onClick={() => { setProject(item.path); setShowProjects(false); }}>
          <span><strong>{item.name}</strong><small>{item.path}</small></span>
          {item.path === cwd && <span className="dd-choice-tick" aria-hidden="true">✓</span>}
        </button>)}
        <button type="button" className="dd-model-option" aria-pressed={!cwd}
          onClick={() => { setProject(''); setShowProjects(false); }}>电脑默认目录</button>
      </div>
    </ChoiceSheet>}
  </main>;
  return children(chat, actions, intro);
}
