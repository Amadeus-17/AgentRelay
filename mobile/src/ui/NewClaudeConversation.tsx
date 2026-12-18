import { useEffect, useMemo, useState, type ReactNode } from 'react';
import type { ClaudeEffort, ClaudeModel, ClaudePermissionMode, ClaudeProject, ClaudeStatus } from '../../../gateway/src/shared/claude';
import type { CodexChannel } from '../codex-channel';
import { gateway } from '../gateway';
import { createClaudeTransport } from '../provider-actions';
import { useClaudeDraft } from '../claude-draft';
import { claudeEffortOptions, claudePromptLimit, claudeRuntimeKey, claudeRuntimeLabel } from '../claude-contract';
import { useClaudeOperation } from '../claude-operations';
import { ChoiceSheet } from './ChoiceSheet';
import { ClaudePermissionSettings } from './ClaudeSessionView';
import { ChevronDown, FolderIcon } from './icons';
import type { ChatActions, ChatModel } from './types';

export const claudeNewChatId = 'claude-unsent-chat';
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
  const [model, setModel] = useState('');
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
  const options = [{ id: '', label: 'CLI 默认模型' }, ...models.filter(item => item.id !== '')];
  const chat: ChatModel = {
    thread: { id: claudeNewChatId, agent: 'claude', ref: { gateway: origin, provider: 'claude', conversationId: claudeNewChatId, scope },
      title: '新对话', project: project?.name, cwd: project?.cwd, updatedAt: 0, state: 'idle' },
    messages: [], running: false, requests: [], hasOlder: false, loading: false, loadingOlder: false,
    ready: connected && canCreate && Boolean(project),
    model: options.find(item => item.id === model)?.label ?? model,
    nextModel: { label: options.find(item => item.id === model)?.label ?? model, selected: model, options },
    claude: { requests: [], permissionMode, effort, effortOptions, settingsEnabled: canChange, requiresHandoff: false, handoffConfirmed: false, runtime },
    showUsage: false, draft: current.text, working: operation.working, uncertain: operation.uncertain || current.uncertain,
    error: error || operation.error,
    notice: operation.uncertain ? '创建结果未确认。先核对会话列表或电脑记录；App 不会自动重发。'
      : !connected && current.text ? '未发送。恢复连接后请手动发送。' : undefined,
    capabilities: { send: Boolean(canChange && project), queue: false, steer: false, stop: false, approve: false },
  };
  const intro = <main className="dd-new-chat">
    <section>
      <p className="dd-new-label">{runtime?.kind === 'wsl' ? 'WSL 项目' : '电脑项目'}</p>
      <button type="button" className="dd-model-option" aria-label="选择 Claude 项目" aria-haspopup="dialog"
        disabled={!canChange || !projects.length} onClick={() => setPicker(true)}>
        <FolderIcon size={18} /><span>{project?.name ?? (reading ? '正在读取项目…' : '选择项目')}</span><ChevronDown size={14} />
      </button>
      {project && <p className="dd-desktop-action dd-claude-project-path">{project.cwd}</p>}
      {!reading && !projects.length && <p className="dd-notice">请先在电脑的 Claude CLI 设置中添加项目目录。</p>}
      <p className="dd-desktop-action">运行环境 {claudeRuntimeLabel(runtime)}</p>
      <ClaudePermissionSettings mode={permissionMode} disabled={!canChange} onChange={actions.selectClaudePermission!} />
      {operation.pending && <button type="button" className="dd-chip" disabled={!connected || operation.working}
        onClick={() => void operation.check()}>核对创建结果</button>}
      {error && <button type="button" className="dd-chip" disabled={reading} onClick={() => setRetry(value => value + 1)}>重试读取项目</button>}
    </section>
    {picker && <ChoiceSheet title="选择 Claude 项目" onClose={() => setPicker(false)}>
      <div className="dd-model-list">{projects.map(item => <button type="button" className="dd-model-option" key={item.id}
        aria-pressed={projectId === item.id} disabled={!canChange} onClick={() => {
          setProjectId(item.id); setPicker(false); setError('');
          try { localStorage.setItem(projectKey, item.id); } catch { /* Keep selection in memory. */ }
        }}><div><strong>{item.name}</strong><small className="dd-claude-project-path">{item.cwd}</small></div>
        {projectId === item.id && <span className="dd-choice-tick" aria-hidden="true">✓</span>}</button>)}</div>
    </ChoiceSheet>}
  </main>;
  return children(chat, actions, intro);
}
