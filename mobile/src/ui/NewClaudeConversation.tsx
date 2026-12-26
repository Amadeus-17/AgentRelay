import { useEffect, useMemo, useState, type ReactNode } from 'react';
import type { ClaudeEffort, ClaudeModel, ClaudePermissionMode, ClaudeProject, ClaudeStatus } from '../../../gateway/src/shared/claude';
import type { CodexChannel } from '../codex-channel';
import { gateway } from '../gateway';
import { createClaudeTransport } from '../provider-actions';
import { claudeModelPicker } from '../claude-model-label';
import { useClaudeDraft } from '../claude-draft';
import { claudeEffortOptions, claudePromptLimit, claudeRuntimeKey, claudeRuntimeLabel } from '../claude-contract';
import { useClaudeOperation } from '../claude-operations';
import { ChoiceSheet } from './ChoiceSheet';
import { ClaudePermissionSettings } from './ClaudeSessionView';
import { AgentGlyph, BrainIcon, ChevronDown, FileIcon, FolderIcon, ShieldIcon, TerminalIcon } from './icons';
import { resolveStarterDraft, type StarterUndoState } from './NewConversation';
import type { ChatActions, ChatModel } from './types';
import './new-chat.css';

const claudeStarters = [
  {
    key: 'overview',
    tone: 'read',
    icon: FileIcon,
    title: '梳理代码',
    sub: '快速了解项目架构与命令',
    prompt: '请快速浏览这个项目，概括整体架构、关键目录和常用命令。',
  },
  {
    key: 'fix',
    tone: 'terminal',
    icon: TerminalIcon,
    title: '修复缺陷',
    sub: '定位根因并补充测试验证',
    prompt: '帮我定位以下问题的根本原因，完成修复并运行相关测试验证：\n',
  },
  {
    key: 'refactor',
    tone: 'edit',
    icon: BrainIcon,
    title: '重构整理',
    sub: '精简逻辑与提升可读性',
    prompt: '请帮我检查以下模块的结构，在不改变外部行为的前提下做精简重构：\n',
  },
  {
    key: 'diff',
    tone: 'plan',
    icon: ShieldIcon,
    title: '审阅改动',
    sub: '复核 diff 与安全边界',
    prompt: '请审查当前 git diff 中的改动，重点检查逻辑缺陷、边界条件与安全性。',
  },
] as const;

export const claudeNewChatId = 'claude-unsent-chat';
const claudeStarterPrompts = claudeStarters.map(item => item.prompt);
export function NewClaudeConversation({ origin, scope, connected, canCreate, models, effortSupported, runtime, channel, onSent, children }: {
  origin: string; scope: string; connected: boolean; canCreate: boolean; models: ClaudeModel[]; effortSupported: boolean; runtime?: ClaudeStatus['runtime'];
  channel: CodexChannel;
  onSent: (id: string) => void; children: (chat: ChatModel, actions: ChatActions, intro: ReactNode) => ReactNode;
}) {
  const [projects, setProjects] = useState<ClaudeProject[]>([]);
  const projectKey = 'agentrelay:claude-project:' + JSON.stringify([origin, scope]);
  const [projectId, setProjectId] = useState(() => {
    try { return localStorage.getItem(projectKey) ?? ''; } catch { return ''; }
  });
  const [choice, setModel] = useState<string>();
  const modelPicker = claudeModelPicker(models, choice);
  const model = modelPicker.selected;
  const [selectedEffort, setSelectedEffort] = useState<ClaudeEffort>('default');
  const [permissionMode, setPermissionMode] = useState<ClaudePermissionMode>('default');
  const [error, setError] = useState('');
  const [reading, setReading] = useState(false);
  const [projectRuntimeKey, setProjectRuntimeKey] = useState<string>();
  const runtimeKey = claudeRuntimeKey(runtime);
  const [retry, setRetry] = useState(0);
  const [picker, setPicker] = useState(false);
  const claudeApi = useMemo(() => createClaudeTransport(channel), [channel]);
  const { draft, current, restore } = useClaudeDraft(origin, claudeNewChatId, scope);
  const [starterUndo, setStarterUndo] = useState<StarterUndoState>();
  useEffect(() => {
    if (starterUndo && current.text !== starterUndo.applied) setStarterUndo(undefined);
  }, [current.text, starterUndo]);
  const operation = useClaudeOperation(origin, claudeNewChatId, connected, (receipt, text) => {
    if (receipt.kind !== 'create' || !receipt.conversationId) return;
    if (text !== undefined && draft.get().text.trim() === text) draft.edit('');
    draft.acknowledge(); onSent(receipt.conversationId);
  }, scope, channel);
  const project = projects.find(row => row.id === projectId);
  useEffect(() => {
    if (!connected) return;
    let alive = true;
    setReading(true);
    void gateway.listClaudeProjects({ gateway: origin }).then(result => {
      if (!alive) return;
      if (result.provider !== 'claude' || !Array.isArray(result.data)) throw new Error('Claude 项目列表格式无效。');
      setProjects(result.data); setProjectRuntimeKey(runtimeKey); setError('');
    }).catch(failure => { if (alive) setError(failure?.message || '暂时无法读取项目。'); })
      .finally(() => { if (alive) setReading(false); });
    return () => { alive = false; };
  }, [connected, origin, retry, runtimeKey]);
  const canChange = connected && canCreate && !operation.pending && !reading && projectRuntimeKey === runtimeKey;
  const effortOptions = claudeEffortOptions(models, model, effortSupported);
  const effort = effortOptions.includes(selectedEffort) ? selectedEffort : 'default';
  const actions: ChatActions = {
    loadOlder() {}, stop() {}, answer() {},
    draftChanged: draft.edit, restoreClaudeDraft: restore,
    refresh() { setRetry(value => value + 1); void operation.check(); },
    acknowledgeDraft() { operation.acknowledge(); draft.acknowledge(); },
    selectNextModel(id) {
      if (canChange && id !== model && (id === '' || models.some(row => row.id === id))) {
        setModel(id); setSelectedEffort('default');
      }
    },
    selectClaudeEffort(value) { if (canChange && effortOptions.includes(value)) setSelectedEffort(value); },
    selectClaudePermission(mode) { if (canChange) setPermissionMode(mode); },
    reportError: operation.report,
    async send(text, mode) {
      const clean = text.trim();
      if (!canChange || mode !== 'idle' || !project) return false;
      if (!clean || clean.length > claudePromptLimit || clean.includes('\0')) throw new Error('消息须为 1–32,000 字，且不能包含空字符。');
      await operation.submit('create', opId => claudeApi.createClaudeConversation({ gateway: origin, opId,
        projectId: project.id, text: clean, permissionMode, ...(model ? { model } : {}), ...(effortOptions.length ? { effort } : {}),
        ...(runtime?.key ? { runtimeKey: runtime.key } : {}) }), undefined, clean);
      return false;
    },
  };
  const chat: ChatModel = {
    thread: { id: claudeNewChatId, agent: 'claude', ref: { gateway: origin, provider: 'claude', conversationId: claudeNewChatId, scope },
      title: '新对话', project: project?.name, cwd: project?.cwd, updatedAt: 0, state: 'idle' },
    messages: [], running: false, requests: [], hasOlder: false, loading: false, loadingOlder: false,
    ready: connected && canCreate && Boolean(project),
    model: modelPicker.label,
    nextModel: modelPicker,
    claude: { requests: [], permissionMode, effort, effortOptions, settingsEnabled: canChange, requiresHandoff: false, handoffConfirmed: false, runtime },
    showUsage: false, draft: current.text, working: operation.working, uncertain: operation.uncertain || current.uncertain,
    error: error || operation.error,
    notice: operation.uncertain ? '创建结果未确认。先核对会话列表或电脑记录；App 不会自动重发。'
      : !connected && current.text ? '未发送。恢复连接后请手动发送。' : undefined,
    capabilities: { send: Boolean(canChange && project), queue: false, steer: false, stop: false, approve: false },
  };
  const starterDisabled = Boolean(operation.pending || operation.working || operation.uncertain || current.uncertain);
  const activeStarterUndo = starterUndo && current.text === starterUndo.applied ? starterUndo : undefined;
  const applyStarter = (item: { title: string; prompt: string }) => {
    if (starterDisabled) return;
    const resolved = resolveStarterDraft(draft.get().text, item, claudeStarterPrompts, activeStarterUndo);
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
        <span className="dd-agent-logo dd-new-glyph" data-provider="claude" aria-hidden="true"><AgentGlyph agent="claude" size={24} /></span>
        <h2>Claude Code</h2>
        <p className="dd-new-sub">选好项目与权限，发首条消息启动会话</p>
      </header>
      <div className="dd-new-project">
        <button type="button" className="dd-model-option dd-picker-trigger" aria-label="选择 Claude 项目" aria-haspopup="dialog"
          disabled={!canChange || !projects.length} onClick={() => setPicker(true)}>
          <FolderIcon size={16} /><span>{project?.name ?? (reading ? '正在读取项目…' : '选择项目')}</span><ChevronDown size={14} />
        </button>
        {project && <p className="dd-new-path dd-claude-project-path" title={project.cwd}>{project.cwd}</p>}
      </div>
      <section className="dd-new-claude-panel" aria-label="会话配置">
        <div className="dd-new-runtime-row">
          <span className="dd-new-runtime-label">运行环境</span>
          <span className="dd-new-runtime-badge">{claudeRuntimeLabel(runtime)}</span>
        </div>
        <ClaudePermissionSettings mode={permissionMode} disabled={!canChange} onChange={actions.selectClaudePermission!} />
      </section>
      <div className="dd-starter-grid" aria-label="快捷开场">
        {claudeStarters.map(item => {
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
      {!reading && !projects.length && <p className="dd-notice dd-new-notice">请先在电脑的 Claude CLI 设置中添加项目目录。</p>}
      {(operation.pending || error) && <div className="dd-new-actions">
        {operation.pending && <button type="button" className="dd-chip" disabled={!connected || operation.working}
          onClick={() => void operation.check()}>核对创建结果</button>}
        {error && <button type="button" className="dd-chip" disabled={reading} onClick={() => setRetry(value => value + 1)}>重试读取项目</button>}
      </div>}
    </div>
    {picker && <ChoiceSheet title="选择 Claude 项目" onClose={() => setPicker(false)}>
      <div className="dd-sheet-group">
        <div className="dd-model-list">{projects.map(item => <button type="button" className="dd-model-option" key={item.id}
          aria-pressed={projectId === item.id} disabled={!canChange} onClick={() => {
            setProjectId(item.id); setPicker(false); setError('');
            try { localStorage.setItem(projectKey, item.id); } catch { /* Keep selection in memory. */ }
          }}><span className="dd-option-body"><strong>{item.name}</strong><small className="dd-claude-project-path">{item.cwd}</small></span>
          {projectId === item.id && <span className="dd-choice-tick" aria-hidden="true">✓</span>}</button>)}</div>
      </div>
    </ChoiceSheet>}
  </main>;
  return children(chat, actions, intro);
}
