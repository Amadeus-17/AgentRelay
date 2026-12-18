import { useRef, useState } from 'react';
import type { ClaudePermissionMode } from '../../../gateway/src/shared/claude';
import { claudePermissionLabels, claudeRuntimeLabel } from '../claude-contract';
import { ChoiceSheet } from './ChoiceSheet';
import { ChevronDown, ShieldIcon } from './icons';
import type { ChatActions, ChatModel } from './types';

const claudePermissionNotes: Record<ClaudePermissionMode, string> = {
  default: '工具需要权限时会询问',
  acceptEdits: '允许文件编辑，其他工具按 CLI 规则确认',
  plan: '限制为规划和阅读操作',
};

export function ClaudePermissionSettings({ mode, disabled, onChange }: {
  mode: ClaudePermissionMode; disabled: boolean; onChange: (mode: ClaudePermissionMode) => void;
}) {
  return <details className="dd-claude-permissions">
    <summary><ShieldIcon size={15} /><span>工具权限</span><small>{claudePermissionLabels[mode]}</small><ChevronDown size={14} /></summary>
    <fieldset className="dd-claude-permission-options" aria-label="工具权限选项" disabled={disabled}>
      {(Object.keys(claudePermissionLabels) as ClaudePermissionMode[]).map(option =>
        <button type="button" key={option} className="dd-model-option" aria-pressed={mode === option} onClick={() => onChange(option)}>
          <div><strong>{claudePermissionLabels[option]}</strong><small>{claudePermissionNotes[option]}</small></div>
          {mode === option && <span aria-hidden="true" className="dd-choice-tick">✓</span>}
        </button>)}
      <p className="dd-desktop-action">下一轮生效</p>
    </fieldset>
  </details>;
}

/** Session handoff is a typed gateway action; copy/check controls never enter the prompt. */
export function ClaudeSessionView({ chat, actions, blocked, open, onOpenChange }: {
  chat: ChatModel; actions: ChatActions; blocked: boolean; open: boolean; onOpenChange: (open: boolean) => void;
}) {
  const [copyResult, setCopyResult] = useState('');
  const [releasing, setReleasing] = useState(false);
  const idField = useRef<HTMLInputElement>(null);
  const claude = chat.claude!;
  const id = chat.thread.ref.conversationId;
  const wsl = claude.runtime?.kind === 'wsl';
  const label = claudeRuntimeLabel(claude.runtime);
  const state = chat.ready ? chat.thread.state : undefined;
  const stateLabel = state === 'running' ? '运行中' : state === 'waiting' ? '等你处理' : state === 'error' ? '任务出错'
    : state === 'idle' ? '空闲' : chat.loading ? '正在读取' : '状态待刷新';
  const releaseLabel = wsl ? '交还桌面版' : '交还电脑';
  const releaseBlocked = blocked || releasing || !claude.canRelease;
  async function copyId() {
    try {
      if (!navigator.clipboard?.writeText) throw new Error('Clipboard unavailable');
      await navigator.clipboard.writeText(id);
      setCopyResult('会话 ID 已复制。');
    } catch {
      idField.current?.focus(); idField.current?.select();
      setCopyResult('会话 ID 已选中，可长按复制。');
    }
  }
  async function release() {
    if (releaseBlocked || !actions.releaseClaude) return;
    setReleasing(true);
    try { await actions.releaseClaude(); }
    catch (error) { actions.reportError?.(error); }
    finally { setReleasing(false); }
  }
  return <div className="dd-claude-session-bar">
    <div className="dd-claude-session-summary">
      <span className="dd-claude-activity" role="status" aria-label="Claude 对话状态" data-state={state}>
        <span className="dd-activity-dot" data-state={state ?? 'idle'} aria-hidden="true" />{stateLabel}
      </span>
      <small title={label}>{label}</small>
    </div>
    <button type="button" className="dd-mini" aria-label="Claude 会话与交接" aria-haspopup="dialog"
      onClick={() => { setCopyResult(''); onOpenChange(true); }}>会话与交接</button>
    {open && <ChoiceSheet title="Claude 会话与交接" onClose={() => onOpenChange(false)}>
      <dl className="dd-claude-session-details">
        <dt>运行环境</dt><dd>{label}</dd>
        {chat.thread.cwd && <><dt>项目目录</dt><dd><code>{chat.thread.cwd}</code></dd></>}
        <dt>原会话 ID</dt><dd>
          <input ref={idField} aria-label="Claude Session ID" value={id} readOnly spellCheck={false}
            onFocus={event => event.currentTarget.select()} />
          <button type="button" className="dd-chip" onClick={() => void copyId()}>复制会话 ID</button>
          {copyResult && <p role="status">{copyResult}</p>}
        </dd>
      </dl>
      {actions.selectClaudePermission && <ClaudePermissionSettings mode={claude.permissionMode}
        disabled={blocked || !claude.settingsEnabled} onChange={actions.selectClaudePermission} />}
      <p className="dd-desktop-action">{wsl
        ? '任务完成或停止后，交还会退出本条 AgentRelay CLI 会话。随后在桌面版重开原会话，即可接着处理。'
        : '任务完成或停止后，交还会退出本条 AgentRelay CLI 会话。可在电脑用上面的原会话 ID 继续。'}</p>
      {chat.running && <p className="dd-notice">任务正在执行，请先等它完成，或关闭面板后停止任务。</p>}
      {claude.released && <p className="dd-notice" role="status">{wsl ? '已交还，现在可在桌面版重开原会话。' : '已交还，现在可在电脑继续原会话。'}</p>}
      {claude.requiresHandoff && !claude.released && <p className="dd-desktop-action">手机当前未持有这条会话。</p>}
      {chat.error && <p className="dd-notice" data-tone="error" role="alert">{chat.error}</p>}
      {chat.uncertain && <p className="dd-notice" role="status">操作结果尚未确认。请刷新原会话核对，操作不会自动重发。</p>}
      {actions.releaseClaude && <button type="button" className="dd-model-option" disabled={releaseBlocked}
        onClick={() => void release()}>{releasing || claude.releasing ? '正在确认交还结果…' : releaseLabel}</button>}
    </ChoiceSheet>}
  </div>;
}
