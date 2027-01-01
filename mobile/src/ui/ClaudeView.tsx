import { openCodexDraft } from '../codex-drafts';
import { providerImages } from '../provider-images';
import { ChoiceSheet } from './ChoiceSheet';
import { FolderIcon, ChevronDown } from './icons';
import { useAgentModels, useClaudePermissions } from '../agent-models';
import { useMemo, useState, useSyncExternalStore, type ReactNode } from 'react';
import { useClaudeConversation } from '../claude';
import { gateway } from '../gateway';
import type { CodexChannel } from '../codex-channel';
import type { ClaudeStatus } from '../gateway';
import type { ChatActions, ChatModel, ThreadSummaryModel } from './types';

type Render = (chat: ChatModel, actions: ChatActions) => ReactNode;
export function ClaudeView({ thread, connected, status, channel, children }: {
  thread: ThreadSummaryModel; connected: boolean; status?: ClaudeStatus;
  channel: CodexChannel; children: Render;
}) {
  const { chat, actions } = useClaudeConversation(thread.ref, thread, connected, status, channel);
  return <>{children(chat, actions)}</>;
}

export function NewClaude({ origin, status, onSent, children }: {
  origin: string; status?: ClaudeStatus; onSent(id: string): void;
  children(chat: ChatModel, actions: ChatActions, intro: ReactNode): ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [selected, select] = useState('');
  const [run, setRun] = useState<{ id: string; start: number }>();
  const projects = status?.projects ?? [];
  const project = projects.find(item => item.id === selected) ?? projects[0];
  const conversationId = 'new-claude';
  const draft = useMemo(() => openCodexDraft(origin, conversationId, 'claude'), [origin, conversationId]);
  const current = useSyncExternalStore(draft.subscribe, draft.get, draft.get);
  const photos = providerImages(draft, origin, conversationId, 'claude');
  const { modelSettings, remember } = useAgentModels('claude', origin, conversationId, status?.models, status?.efforts);
  const { permissionMode, permissionSettings, rememberPermission } = useClaudePermissions(origin, conversationId, status?.permissionModes);
  const chat: ChatModel = { permissionSettings, commands: status?.commands, modelSettings, working: current.working,
    draft: current.text, draftImages: current.images, imageOrigin: origin,
    thread: { agent: 'claude', id: conversationId, title: '新建 Claude 对话', updatedAt: 0,
      ref: { provider: 'claude', gateway: origin, conversationId }, state: run ? 'running' : 'idle' },
    running: !!run, runningSince: run?.start, ready: !!status, messages: [], requests: [],
    loading: false, loadingOlder: false, hasOlder: false, stopLabel: '停止', stopBlocked: false,
    capabilities: { send: !!project && !run, stop: !!run, steer: false, queue: false, approve: false },
  };
  return <>{children(chat, {
    loadOlder() {}, answer() {}, draftChanged: draft.edit, ...photos.actions,
    stop() { if (run) return gateway.stopClaude({ gateway: origin, conversationId: run.id }); },
    async send(text) {
      if (!project || run || (!text.trim() && !current.images?.length)) return false;
      const action = draft.begin(draft.get().text || text);
      if (!action) return false;
      const requestId = crypto.randomUUID();
      try {
        const prompt = await photos.prompt(text);
        setRun({ id: requestId, start: Date.now() });
        const response = await gateway.createClaudeConversation({ gateway: origin, requestId, projectId: project.id,
          wslPath: project.wslPath, text: prompt, ...(permissionMode && { permissionMode }), ...modelSettings.turnOverrides });
        if (response.is_error) throw new Error(response.result || 'Claude 未完成，请检查会话列表。');
        action.confirmed();
        remember(response.conversationId);
        rememberPermission(response.conversationId);
        onSent(response.conversationId);
        return true;
      } finally { action.finish(); setRun(undefined); }
    },
  }, <main className="dd-new-chat">
    <section>
      <p className="dd-new-label">工作目录</p>
      <button type="button" className="dd-model-option" aria-label="选择工作目录" aria-haspopup="dialog"
        disabled={current.working || !!run || !project} onClick={() => setOpen(true)}>
        <FolderIcon size={18} /><span>{project?.wslPath ?? '未发现 WSL 项目'}</span><ChevronDown size={14} />
      </button>
    </section>
    {open && <ChoiceSheet title="选择工作目录" onClose={() => setOpen(false)}>
      <div className="dd-model-list">{projects.map(p =>
        <button className="dd-model-option" type="button" key={p.id} aria-pressed={p.id === project?.id}
          onClick={() => { select(p.id); setOpen(false); }}>
          <strong>{p.wslPath}</strong>{p.id === project?.id && <span className="dd-choice-tick" aria-hidden="true">✓</span>}
        </button>)}</div>
    </ChoiceSheet>}
  </main>)}</>;
}
