import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ClaudeApproval } from './ClaudeApproval';
import { CLAUDE_FOLLOW } from '../../../gateway/src/shared/claude';
import { claudeModelLabel } from '../claude-model-label';
import type { ClaudeEffort } from '../../../gateway/src/shared/claude';
import { ApprovalDock } from '../../../gateway/src/client/components/ApprovalDock';
import { ChoiceSheet } from './ChoiceSheet';
import { ModelSheet } from './ModelSheet';
import { PageBar } from './PageBar';
import { ChatHistory } from './ChatHistory';
import { GatewayRestartBanner } from './GatewayRestartBanner';
import { QuestionCard } from '../../../gateway/src/client/components/QuestionDock';
import { ClaudeUsageView, useClaudeQuotaRing } from './ClaudeUsageView';
import { ClaudeSessionView } from './ClaudeSessionView';
import { ChatUsage, UsageRings, contextPercent, resolveChatQuotaWindow } from './ChatUsage';
import { ButlerDockTrigger, ComposerPet, usePetVisibility } from './butler/ComposerPet';
import { DraftImagePreview } from './DraftImages';
import { maxAntigravityImages, maxClaudeImages, maxImages } from '../codex-images';
import { antigravityModelFamilies } from '../antigravity-models';
import { conversationKey } from '../conversation-ref';
import { elapsed } from './format';
import { AgentGlyph, ChevronDown, ChevronRight, HomeIcon, PlusIcon, QueueIcon, RefreshIcon, SendIcon, ShieldIcon, SparkIcon, SteerIcon, StopIcon } from './icons';
import { useTheme } from './theme';
import type { AgentCardModel, ChatActions, ChatModel, LinkInfo, QueuedMessageModel, SendMode, ThreadSummaryModel } from './types';
import './chat.css';

function MenuIcon({ size = 19 }: { size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M4.5 7.5h15M4.5 12h15M4.5 16.5h15" />
  </svg>;
}

function ComposeIcon({ size = 18 }: { size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.85" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M12 4.5H6.5a2 2 0 0 0-2 2v11a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2V12" />
    <path d="M18.4 3.6a1.9 1.9 0 0 1 2.7 2.7L12 15.4 8.5 16.5l1.1-3.5z" />
  </svg>;
}

function SparkLeadIcon() {
  return <svg className="dd-chrome-model-lead" width={12} height={12} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M12 3.5 14 9.5 20 11.5 14 13.5 12 19.5 10 13.5 4 11.5 10 9.5z" />
  </svg>;
}

function PhotoTileIcon() {
  return <svg width={20} height={20} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <rect x="3.5" y="5" width="17" height="14" rx="3" />
    <circle cx="9" cy="10" r="1.5" />
    <path d="m20.5 15.5-4.3-4.3a1.6 1.6 0 0 0-2.3 0L7.5 17.6" />
  </svg>;
}

function UsageTileIcon() {
  return <svg width={20} height={20} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M12 3.5a8.5 8.5 0 1 0 8.5 8.5H12z" />
    <path d="M15 4.2a8.5 8.5 0 0 1 4.8 4.8H15z" />
  </svg>;
}

function RunningLabel({ hasDraft, agentName, startedAt, compact, persistent }: {
  hasDraft: boolean; agentName: string; startedAt?: number; compact?: boolean; persistent?: boolean;
}) {
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!startedAt || hasDraft) return;
    const timer = window.setInterval(() => setTick(value => value + 1), 1000);
    return () => window.clearInterval(timer);
  }, [hasDraft, startedAt]);
  const duration = startedAt && !hasDraft ? ` · ${elapsed(startedAt)}` : '';
  return <span className="dd-run-label">{persistent ? '持续模式运行中' + duration : compact ? '运行中' + duration :
    hasDraft ? '正在执行，补充内容要：' : `${agentName} 正在执行${startedAt ? ` · ${elapsed(startedAt)}` : ''}`}</span>;
}

const queueLabels: Record<QueuedMessageModel['status'], string> = {
  submitting: '正在提交排队…',
  queued: '已提交排队',
  accepted: '等待原对话确认',
  appended: '已交给桌面，等待读取',
  unknown: '排队结果待核对',
};

function QueuedMessage({ message }: { message: QueuedMessageModel }) {
  const title = <><QueueIcon size={15} /><strong>{queueLabels[message.status]}</strong></>;
  const hint = message.status === 'queued' ? '本轮结束后发送' : undefined;
  return message.text ? <details className="dd-queued-message">
    <summary>{title}<span>{hint ?? message.text}</span><ChevronDown size={14} /></summary>
    <p className="dd-queued-text">{message.text}</p>
  </details> : <div className="dd-queued-message dd-queued-status" role="status">{title}{hint && <span>{hint}</span>}</div>;
}

function compactCodexModelPart(label: string): string {
  if (label === '模型·跟随桌面') return '';
  return label
    .replace(/^(?:openai\/)?gpt-(?=\d)/i, '')
    .replace(/^Claude (?=Sonnet|Opus|Haiku)/i, '')
    .replace(/^模型[·\s]+/, '');
}

function compactCodexEffortPart(label: string): string {
  if (label === '推理·跟随桌面') return '';
  return label.replace(/^推理[·\s]+/, '');
}

function compactAntigravityBase(label: string): string {
  return label
    .replace(/^Gemini\s+\d+(?:\.\d+)?\s+/i, '')
    .replace(/^Claude\s+(?=Sonnet|Opus|Haiku)/i, '')
    .trim() || label;
}

function compactAntigravityFollowModel(label: string): string {
  const clean = label.trim();
  if (!clean || clean === '模型未知' || clean === '跟随桌面') return '';
  if (clean === '编排器模式') return '编排器';
  return clean
    .replace(/\s*[（(](?:minimal|low|medium|high|x-?high|max|ultra)[)）]\s*$/i, '')
    .replace(/^Gemini\s+\d+(?:\.\d+)?\s+/i, '')
    .replace(/^Gemini\s+(?=(?:Neon|Hydrogen|Pro|Flash|Ultra)\b)/i, '')
    .replace(/^Claude\s+(?=Sonnet|Opus|Haiku)/i, '')
    .trim() || clean;
}

const claudeEffortLabels: Record<ClaudeEffort, string> = {
  default: '默认', low: '低', medium: '中', high: '高', xhigh: '极高', max: '最高',
};

interface ChatProps {
  /** The butler may preload the chat behind its confirmation card. */
  deferHandoff?: boolean;
  chat: ChatModel;
  actions: ChatActions;
  link: LinkInfo;
  agents: AgentCardModel[];
  onOpenDrawer: () => void;
  onHome: () => void;
  onNewThread?: () => void;
  onAskButler?: (thread?: ThreadSummaryModel) => void;
  intro?: ReactNode;
}

export function Chat(props: ChatProps) {
  return <Conversation key={conversationKey(props.chat.thread.ref)} {...props} />;
}

function Conversation({ chat, actions, link, agents, onOpenDrawer, onHome, onNewThread, onAskButler, intro, deferHandoff }: ChatProps) {
  const { resolved: themeResolved, setMode: setThemeMode } = useTheme();
  const [draft, setDraft] = useState(chat.draft ?? '');
  const [sending, setSending] = useState(false);
  const [localError, setLocalError] = useState('');
  const [changedWhileRunning, setChangedWhileRunning] = useState(false);
  const [picker, setPicker] = useState<'codex' | 'ag-unified' | 'claude-unified'>();
  const [handoffPrompt, setHandoffPrompt] = useState<string>();
  const [sessionOpen, setSessionOpen] = useState(false);
  const [quickSheetOpen, setQuickSheetOpen] = useState(false);
  const [usageOpenSignal, setUsageOpenSignal] = useState(0);
  const handoffShown = useRef(false);
  const [changingModel, setChangingModel] = useState(false);
  const modelRequest = useRef(false);
  const area = useRef<HTMLTextAreaElement>(null);
  const imageInput = useRef<HTMLInputElement>(null);
  const [preparingImages, setPreparingImages] = useState(false);
  const account = agents.find(agent => agent.id === chat.thread.agent);
  const agentName = account?.name ?? 'Codex';
  const antigravity = chat.thread.agent === 'antigravity';
  const claude = chat.claude;
  const waiting = (antigravity || Boolean(claude)) && chat.thread.state === 'waiting';
  const running = chat.running && !waiting;
  const caps = chat.capabilities;
  const images = chat.draftImages ?? [];
  const imageLimit = antigravity ? maxAntigravityImages : claude ? maxClaudeImages : maxImages;
  const hasDraft = draft.trim().length > 0 || images.length > 0;
  const connected = link.phase === 'connected';
  // Labels follow the smoothed state; sending and controls still follow the real one.
  const shownLink = link.display ?? link.phase;
  const desktopUnavailable = connected && chat.codexDesktopStatus !== undefined && chat.codexDesktopStatus !== 'ready';
  const ready = connected && !link.restarting && (chat.ready ?? !chat.loading);
  const working = changingModel || preparingImages || sending || chat.working;
  const defer = Boolean(chat.canDefer && !ready);
  const waitingOutbox = chat.outbox?.some(item => !item.error);
  const pendingStop = chat.outbox?.some(item => item.intent.kind === 'stop' && !item.error);
  const blocked = (!ready && !defer) || working || chat.uncertain;
  const queueBlocked = blocked || Boolean(chat.pendingQueue);
  const stopLabel = chat.stopLabel ?? '停止';
  const waitingStop = waiting && caps.stop && (Boolean(claude) || stopLabel === '立即停止');
  const showNativeRequests = Boolean(caps.approve && chat.nativeRequests?.length && actions.respond);
  const nativeRequestBlocked = antigravity ? (!ready && !defer) || chat.uncertain : blocked;
  const canStop = Boolean(caps.stop && ready || defer && chat.targetTurnId);
  const stopBlocked = pendingStop || (defer ? !chat.targetTurnId : chat.stopBlocked === undefined
    ? waitingStop ? nativeRequestBlocked : blocked : !ready || (!antigravity && sending) || chat.stopBlocked);
  const previewRequest = caps.approve && chat.nativeRequests === undefined ? chat.requests[0] : undefined;
  const queueByDefault = !antigravity && !chat.persistentTurn && (caps.queue || defer);
  const defaultSendBlocked = running && queueByDefault ? queueBlocked : blocked;
  const canSend = caps.send || defer;
  const handoffSnapshot = !claude?.handoffConfirmed && actions.confirmClaudeHandoff ? claude?.handoffSnapshot : undefined;
  const isStop = running && !hasDraft && canStop && !waitingOutbox;
  const sendDisabled = isStop ? stopBlocked :
    defaultSendBlocked || !hasDraft || (running && antigravity && !caps.steer && !defer) || (running ? !(caps.queue || caps.steer || defer) : !canSend && !handoffSnapshot);
  const settings = chat.modelSettings;
  const nextModel = chat.nextModel?.options.length && actions.selectNextModel ? chat.nextModel : undefined;
  const families = useMemo(() => antigravity && nextModel ? antigravityModelFamilies(nextModel.options) : [], [antigravity, nextModel?.options]);
  const family = families.find(item => item.variants.some(variant => variant.id === nextModel?.selected));
  const variant = family?.variants.find(item => item.id === nextModel?.selected);
  const hasEffortPicker = Boolean(family && family.variants.length > 1);
  const antigravityModelBlocked = Boolean(changingModel || (intro && (working || chat.uncertain)));
  const modelDisabled = false;
  const claudeSettingsBlocked = Boolean(blocked || !claude?.settingsEnabled);
  const claudeEffortOptions = claude?.effortOptions;
  const hasClaudeEffortPicker = Boolean(actions.selectClaudeEffort && claudeEffortOptions && claudeEffortOptions.length > 1);
  const claudeEffort = claude?.effort ?? 'default';

  const claudeQuotaRing = useClaudeQuotaRing(claude ? account?.claudeQuota : undefined);
  const nonClaudeQuota = resolveChatQuotaWindow({
    account,
    provider: chat.thread.agent,
    accountQuota: chat.accountQuota,
    accountQuotaReadFailed: chat.accountQuotaReadFailed,
  });
  const usageQuotaRing = claude ? claudeQuotaRing : nonClaudeQuota.ringQuota;
  const usageOpenLabel = claude ? '查看 Claude 额度和用量' : antigravity ? '查看 Antigravity 用量' : '查看上下文与额度';
  const ctxPct = contextPercent(chat.contextUsage);
  const quotaRemaining = usageQuotaRing ? Math.max(0, 100 - usageQuotaRing.usedPercent) : undefined;
  const usageAlert: 'danger' | 'warn' | undefined = chat.showUsage === false ? undefined
    : ((ctxPct !== undefined && ctxPct > 90) || (quotaRemaining !== undefined && quotaRemaining < 20)) ? 'danger'
    : (ctxPct !== undefined && ctxPct >= 70) ? 'warn' : undefined;

  const telemetryText = useMemo(() => {
    if (chat.showUsage === false) return '';
    const parts: string[] = [];
    if (ctxPct !== undefined) parts.push(`上下文 ${Math.round(ctxPct)}%`);
    if (quotaRemaining !== undefined) {
      parts.push(`${usageQuotaRing?.label ?? '额度'} ${Math.round(quotaRemaining)}%`);
    }
    return parts.join(' · ');
  }, [chat.showUsage, ctxPct, quotaRemaining, usageQuotaRing?.label]);

  const openUsageFromQuickSheet = () => {
    setQuickSheetOpen(false);
    setUsageOpenSignal(value => value + 1);
  };

  useEffect(() => {
    if (!handoffSnapshot || !ready || handoffPrompt && handoffPrompt !== handoffSnapshot) setHandoffPrompt(undefined);
    else if (!deferHandoff && !blocked && !claude?.released && !handoffShown.current && !picker && !sessionOpen && !quickSheetOpen) {
      handoffShown.current = true;
      setHandoffPrompt(handoffSnapshot);
    }
  }, [deferHandoff, blocked, claude?.released, handoffPrompt, handoffSnapshot, picker, quickSheetOpen, ready, sessionOpen]);

  useEffect(() => { if (!running) setChangedWhileRunning(false); }, [running]);
  useEffect(() => {
    if ((picker === 'ag-unified' || picker === 'claude-unified') && !nextModel) setPicker(undefined);
  }, [nextModel, picker]);

  useEffect(() => {
    if (chat.draft !== undefined) setDraft(chat.draft);
  }, [chat.draft]);

  const draftRef = useRef(draft);
  draftRef.current = draft;
  const draftChangedRef = useRef(actions.draftChanged);
  draftChangedRef.current = actions.draftChanged;
  useEffect(() => {
    const onPrefill = (event: Event) => {
      const detail = (event as CustomEvent<string | { text?: string; prompt?: string; append?: boolean }>).detail;
      const text = typeof detail === 'string' ? detail : (detail?.text ?? detail?.prompt ?? '');
      if (!text) return;
      const append = typeof detail === 'object' && detail !== null && detail.append === true;
      const next = append && draftRef.current.trim() ? `${draftRef.current.trimEnd()}\n${text}` : text;
      setDraft(next);
      draftChangedRef.current?.(next);
      area.current?.focus();
    };
    window.addEventListener('agentrelay-prefill-draft', onPrefill);
    return () => window.removeEventListener('agentrelay-prefill-draft', onPrefill);
  }, []);

  useLayoutEffect(() => {
    const el = area.current;
    if (!el) return;
    const resize = () => {
      el.style.height = 'auto';
      const maxHeight = Number.parseFloat(window.getComputedStyle(el).maxHeight) || 132;
      el.style.height = Math.max(36, Math.min(maxHeight, el.scrollHeight)) + 'px';
    };
    resize();
    window.addEventListener('resize', resize);
    return () => window.removeEventListener('resize', resize);
  }, [draft]);

  const report = actions.reportError ?? ((error: unknown) => {
    setLocalError(error instanceof Error ? error.message : '暂时无法完成此操作。');
  });

  async function selectNextModel(id: string) {
    if (modelRequest.current || (claude ? claudeSettingsBlocked : antigravityModelBlocked) || !nextModel?.options.some(option => option.id === id) || !actions.selectNextModel) return;
    modelRequest.current = true;
    setChangingModel(true);
    setLocalError('');
    try {
      await actions.selectNextModel(id);
    } catch (error) {
      report(error);
    } finally {
      modelRequest.current = false;
      setChangingModel(false);
    }
  }

  const submit = async (mode: SendMode) => {
    const text = draft.trim();
    if (!hasDraft || (mode === 'queue' ? queueBlocked : blocked)) return;
    if (mode === 'idle' && handoffSnapshot) {
      handoffShown.current = true;
      setHandoffPrompt(handoffSnapshot);
      return;
    }
    setLocalError('');
    setSending(true);
    try {
      const ok = await actions.send(text, mode);
      if (ok) { setDraft(''); actions.draftChanged?.(''); }
    } catch (error) {
      report(error);
    } finally {
      setSending(false);
    }
  };

  const statusText = desktopUnavailable ? 'Codex 未就绪' : link.syncing ? '正在同步' : shownLink === 'connected' ? (link.via ?? '已连接')
    : shownLink === 'reconnecting' ? '重新连接中' : shownLink === 'offline' ? '已断开' : '连接中';
  const statusState = desktopUnavailable ? 'reconnecting' : shownLink;
  const attachDisabled = !(caps.send || claude?.route === 'desktop' && caps.steer) || working || chat.uncertain || images.length >= imageLimit;

  // Unified top-bar Model · Effort pill (Codex, Antigravity, Claude, or read-only observed pill)
  let topModelPill: ReactNode = null;
  if (settings) {
    const modelPart = compactCodexModelPart(settings.modelLabel);
    const effortPart = compactCodexEffortPart(settings.effortLabel);
    const displayText = !modelPart && !effortPart
      ? '默认模型'
      : modelPart && !effortPart
        ? modelPart
        : !modelPart && effortPart
          ? (settings.persistent ? '持续模式' : `默认 · ${effortPart}`)
          : `${modelPart} · ${effortPart}`;
    const fullTitle = [settings.modelLabel, settings.effortLabel, settings.speedLabel].filter(Boolean).join(' · ');
    topModelPill = <button
      type="button"
      className="dd-chrome-model"
      aria-label="模型与推理"
      aria-haspopup="dialog"
      title={fullTitle}
      data-persistent={settings.persistent || undefined}
      disabled={Boolean(modelDisabled || settings.models.length < 2)}
      onClick={() => setPicker('codex')}
    >
      {settings.persistent ? <span className="dd-chrome-persist-mark" aria-hidden="true">∞</span> : <SparkLeadIcon />}
      <span>{displayText}</span>
      {settings.speedLabel === '快速' && <svg className="dd-speed-mark" viewBox="0 0 16 16" width="14" height="14" role="img" aria-label="快速模式">
        <path fill="currentColor" d="M9.7 0 2.5 9.2h4L5.7 16l7.8-9.6H9z"/>
      </svg>}
      <ChevronDown size={13} />
    </button>;
  } else if (nextModel && claude) {
    const modelText = claudeModelLabel(nextModel.selected, nextModel.label, nextModel.options);
    const effectiveEffort = claudeEffort === 'default' && nextModel.following && nextModel.desktopEffort
      ? nextModel.desktopEffort : claudeEffort;
    const effortText = claudeEffortLabels[effectiveEffort];
    const displayText = nextModel.following && !nextModel.desktopLabel && (!hasClaudeEffortPicker || claudeEffort === 'default')
      ? '跟随桌面'
      : hasClaudeEffortPicker
        ? `${modelText} · ${effortText}`
        : modelText;
    topModelPill = <button
      type="button"
      className="dd-chrome-model"
      aria-label="模型与推理"
      aria-haspopup="dialog"
      title={displayText}
      disabled={claudeSettingsBlocked}
      onClick={() => setPicker('claude-unified')}
    >
      <SparkLeadIcon />
      <span>{displayText}</span>
      <ChevronDown size={13} />
    </button>;
  } else if (nextModel && antigravity) {
    const rawModel = hasEffortPicker ? family!.label : variant?.label ?? nextModel.label;
    const manualDisplay = hasEffortPicker && variant?.effort
      ? `${compactAntigravityBase(family!.label)} · ${variant.effort}`
      : compactAntigravityBase(rawModel);
    const manualTitle = hasEffortPicker && variant?.effort
      ? `${family!.label} · ${variant.effort}`
      : rawModel;
    const followTarget = compactAntigravityFollowModel(nextModel.desktopLabel ?? rawModel);
    const followTitleTarget = nextModel.desktopLabel
      ? (hasEffortPicker && variant?.effort ? manualTitle : nextModel.desktopLabel)
      : (rawModel && rawModel !== '模型未知' && rawModel !== '跟随桌面' ? manualTitle : '');
    const displayText = nextModel.following
      ? (followTarget ? `跟随 · ${followTarget}` : '跟随桌面')
      : manualDisplay;
    const fullTitle = nextModel.following
      ? (followTitleTarget ? `跟随桌面 · ${followTitleTarget}` : '跟随桌面')
      : manualTitle;
    topModelPill = <button
      type="button"
      className="dd-chrome-model"
      aria-label="模型与推理"
      aria-haspopup="dialog"
      title={fullTitle}
      data-following={nextModel.following || undefined}
      disabled={Boolean(antigravityModelBlocked)}
      onClick={() => setPicker('ag-unified')}
    >
      <SparkLeadIcon />
      <span>{displayText}</span>
      <ChevronDown size={13} />
    </button>;
  } else if (actions.openInitialModel && chat.model) {
    topModelPill = <button
      type="button"
      className="dd-chrome-model"
      aria-label="模型与推理"
      aria-haspopup="dialog"
      title={chat.model}
      disabled={!connected || Boolean(working || chat.uncertain)}
      onClick={actions.openInitialModel}
    >
      <SparkLeadIcon />
      <span>{chat.model}</span>
      <ChevronDown size={13} />
    </button>;
  } else if (chat.thread.agent === 'antigravity' && !intro) {
    topModelPill = <span className="dd-chrome-model dd-observed-model" title={chat.model ?? '模型未知'}>
      <span>{chat.model ?? '模型未知'}</span>
    </span>;
  } else if (chat.model) {
    const text = (claude ? claudeModelLabel('', chat.model) : chat.model) + (chat.effort ? ` · ${chat.effort}` : '');
    topModelPill = <span className="dd-chrome-model dd-chrome-model-readonly" title={text}>
      <span>{text}</span>
    </span>;
  }

  const { isExplicitlyHidden: petExplicitlyHidden } = usePetVisibility();
  const petState: 'idle' | 'running' | 'waiting' | 'error' =
    (chat.error || localError || chat.thread.state === 'error') ? 'error'
    : (waiting || showNativeRequests || Boolean(previewRequest) || Boolean(claude?.requests.length) || Boolean(chat.asyncQuestions?.length) || chat.thread.state === 'waiting') ? 'waiting'
    : (running || chat.thread.state === 'running') ? 'running' : 'idle';
  const petTucked = Boolean(
    intro || showNativeRequests || previewRequest || claude?.requests.length || chat.asyncQuestions?.length
    || chat.error || localError || chat.uncertain
    || running || waiting || waitingStop
    || Boolean(connected && chat.backgroundRunning)
    || Boolean(!chat.error && !localError && !chat.uncertain && chat.notice)
    || Boolean(connected && chat.stopHint)
    || Boolean(actions.restoreClaudeDraft && !chat.uncertain && !working)
    || Boolean(settings?.error && caps.send)
    || Boolean(settings && !settings.error && caps.send && (settings.effortHint || (changedWhileRunning && running)))
    || images.length > 0 || preparingImages
    || chat.pendingQueue || chat.waitingDelivery?.length || chat.outbox?.length,
  );
  const showInlineButler = Boolean(onAskButler && petTucked && !petExplicitlyHidden);
  const openButlerFromChat = onAskButler ? () => onAskButler(intro ? undefined : chat.thread) : undefined;

  return <div className="dd-chat">
    {intro ? <>
      <PageBar title="新对话" backLabel="回到工作台" onBack={onHome} actions={
        <button type="button" className="dd-icon-btn dd-chrome-btn" aria-label="全部对话" onClick={onOpenDrawer}><MenuIcon size={19} /></button>
      } />
      <div className="dd-crumb dd-crumb-intro">
        <span className="dd-crumb-path">
          <span className="dd-crumb-context">
            <span className="dd-agent-switch" data-provider={chat.thread.agent} aria-label={agentName}>
              <AgentGlyph agent={chat.thread.agent} size={12} />
            </span>
            <b>{agentName}</b>
            <span className="dd-pill" title={desktopUnavailable ? `已连接 ${link.computer ?? '网关'}，等待 Codex Desktop` : undefined}>
              <span className="dd-dot" data-state={statusState} />{statusText}
            </span>
          </span>
        </span>
        {topModelPill}
      </div>
    </> : <header className="dd-chat-top">
      <button type="button" className="dd-icon-btn dd-chrome-btn" aria-label="全部对话" onClick={onOpenDrawer}><MenuIcon size={19} /></button>
      <div
        className="dd-crumb dd-chrome-pill"
        tabIndex={0}
        onClick={() => setQuickSheetOpen(true)}
        onKeyDown={event => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            setQuickSheetOpen(true);
          }
        }}
      >
        <div className="dd-crumb-main">
          <span className="dd-crumb-path" role="heading" aria-level={1}
            aria-label={[chat.thread.project, chat.thread.title, '会话 ID ' + chat.thread.ref.conversationId].filter(Boolean).join(' · ')}>
            <b>{chat.thread.title}</b>
          </span>
          <div className="dd-crumb-meta">
            <span className="dd-agent-switch" data-provider={chat.thread.agent} aria-label={agentName}>
              <AgentGlyph agent={chat.thread.agent} size={10} />
            </span>
            <span className="dd-pill" title={desktopUnavailable ? `已连接 ${link.computer ?? '网关'}，等待 Codex Desktop` : undefined}>
              <span className="dd-dot" data-state={statusState} />{statusText}
            </span>
          </div>
        </div>
      </div>
      <div className="dd-chat-top-right">
        {topModelPill}
        {onNewThread && <button type="button" className="dd-icon-btn dd-chrome-btn" aria-label="新对话" onClick={onNewThread}><ComposeIcon size={18} /></button>}
      </div>
    </header>}

    {!intro && claude && <ClaudeSessionView chat={chat} actions={actions} blocked={Boolean(blocked)} open={sessionOpen} onOpenChange={setSessionOpen} />}
    {!deferHandoff && handoffPrompt && handoffPrompt === handoffSnapshot && ready && <ChoiceSheet title="从手机接续会话" onClose={() => setHandoffPrompt(undefined)}>
      <p className="dd-claude-handoff-note">请先关闭电脑上打开的这条会话，再确认接续。只停止回复时，电脑仍可能占用会话。</p>
      <div className="dd-claude-handoff-actions">
        <button type="button" className="dd-secondary" onClick={() => setHandoffPrompt(undefined)}>稍后</button>
        <button type="button" className="dd-primary" disabled={Boolean(blocked)} onClick={() => {
          actions.confirmClaudeHandoff?.(handoffPrompt);
          setHandoffPrompt(undefined);
        }}>我已关闭，允许接续</button>
      </div>
    </ChoiceSheet>}
    <GatewayRestartBanner phase={link.restarting} />
    {intro ?? (chat.error && !chat.ready && !chat.messages.length ? <div className="dd-chat-scroll" /> :
      <ChatHistory
        conversationRef={chat.thread.ref}
        cwd={chat.thread.cwd}
        messages={chat.messages}
        activeTurnId={chat.running ? chat.targetTurnId : undefined}
        agent={chat.thread.agent}
        agentName={agentName}
        hasOlder={chat.hasOlder}
        loadingOlder={chat.loadingOlder}
        loading={chat.loading}
        ready={chat.ready ?? !chat.loading}
        loadOlder={actions.loadOlder}
        loadDetails={actions.loadDetails}
        telemetry={telemetryText ? { text: telemetryText, onOpen: () => setUsageOpenSignal(value => value + 1) } : undefined}
      />)}

    <div className="dd-dock">
      {(chat.error || localError) && <p className="dd-notice" data-tone="error" role="alert">{chat.error || localError}</p>}
      {chat.error && !chat.ready && connected && actions.refresh && <button type="button" className="dd-chip" onClick={actions.refresh}>重新读取</button>}
      {actions.restoreClaudeDraft && !chat.uncertain && !working && <div className="dd-draft-confirm">
        <p className="dd-notice">有一份旧版草稿未标明 Claude 环境。请核对当前用户和会话。</p>
        <button type="button" className="dd-chip" onClick={() => {
          try { actions.restoreClaudeDraft?.(); } catch (error) { actions.reportError?.(error); }
        }}>已核对，取回草稿</button>
      </div>}
      {chat.uncertain && <div className="dd-draft-confirm">
        <p className="dd-notice">{chat.notice || '上次操作的结果还没确认，草稿已保留。请先在电脑上核对。'}</p>
        {actions.acknowledgeDraft && <button type="button" className="dd-chip" disabled={working} onClick={actions.acknowledgeDraft}>我已在电脑上核对</button>}
      </div>}
      {!chat.error && !localError && !chat.uncertain && chat.notice && <p className="dd-notice" role="status">{chat.notice}</p>}
      {(canSend || chat.canDefer) && actions.answerAsyncQuestion && Boolean(chat.asyncQuestions?.length) &&
        <div className="dd-chat-native-requests"><section className="approval-dock" aria-label="等待回答的问题">
          {chat.asyncQuestions!.map(group => <div key={group.id} id={'dd-question-' + group.id} tabIndex={-1}>
            <QuestionCard group={group} disabled={Boolean(blocked)} showPreparation
              queuedAnswer={chat.outbox?.find(entry => entry.intent.kind === 'question' && entry.intent.group.id === group.id)}
              onSubmit={(text, onDispatched) => actions.answerAsyncQuestion!(group, text, onDispatched)} onError={report} />
          </div>)}
        </section></div>}
      {showNativeRequests && <fieldset className="dd-chat-native-requests" disabled={nativeRequestBlocked}>
        <ApprovalDock agentName={agentName} singleRequestDecisions={antigravity} requests={chat.nativeRequests!}
          onRespond={(request, result) => actions.respond!(request.requestId, result)} onError={report} />
      </fieldset>}
      {claude && actions.respondClaude && claude.requests.map(request => <ClaudeApproval key={JSON.stringify([request.id, request.createdAt, request.toolUseId])}
        request={request} disabled={Boolean(blocked || !caps.approve)} respond={actions.respondClaude!} report={report} />)}
      {antigravity && waiting && !showNativeRequests &&
        <div className="dd-approval" role="status">
          <div className="dd-approval-head">
            <span className="dd-approval-icon" aria-hidden="true"><ShieldIcon size={16} /></span>
            <div className="dd-approval-head-copy">
              <h4>等待桌面处理</h4>
              <p className="dd-desktop-action">请在电脑上的 Antigravity 处理。</p>
            </div>
          </div>
        </div>}
      {previewRequest && <div className="dd-approval" role="alertdialog" aria-label="需要你的批准">
        <div className="dd-approval-head">
          <span className="dd-approval-icon" aria-hidden="true"><ShieldIcon size={16} /></span>
          <div className="dd-approval-head-copy"><h4>{previewRequest.title}</h4></div>
        </div>
        {previewRequest.detail && <pre className="dd-approval-code" data-kind={previewRequest.kind === 'command' ? 'command' : undefined}>{previewRequest.detail}</pre>}
        {(previewRequest.kind === 'command' || previewRequest.kind === 'file') && <div className="dd-approval-actions">
          <button type="button" disabled={blocked} onClick={() => actions.answer(previewRequest.id, false)}>拒绝</button>
          <button type="button" className="dd-allow" disabled={blocked} onClick={() => actions.answer(previewRequest.id, true)}>允许</button>
        </div>}
      </div>}
      {(running || waitingStop) && <div className="dd-run">
        {running && <>
          <span className="dd-activity-dot" data-state="running" aria-hidden="true" />
          <RunningLabel hasDraft={hasDraft} agentName={agentName} compact={antigravity || Boolean(claude)}
            persistent={chat.persistentTurn} startedAt={!connected && antigravity ? undefined : chat.runningSince} />
          <span className="dd-spacer" />
        </>}
        <span className="dd-run-actions">
          {running && hasDraft && <>
            {caps.queue && <button type="button" className="dd-chip" disabled={queueBlocked} onClick={() => void submit('queue')}><QueueIcon size={15} />排队</button>}
            {caps.steer && <button type="button" className="dd-chip" data-tone="primary" disabled={blocked} onClick={() => void submit('steer')}><SteerIcon size={15} />{chat.steerLabel ?? '立即引导'}</button>}
          </>}
          {canStop && (!hasDraft || chat.stopLabel) && <button type="button" className="dd-chip" data-tone="stop"
            disabled={stopBlocked} onClick={actions.stop}><StopIcon size={14} />{stopLabel}</button>}
        </span>
      </div>}
      {connected && running && chat.runningStep && <div className="dd-run-step" role="status" aria-label="当前步骤">
        <strong>{chat.runningStep.label}</strong>{chat.runningStep.detail && <span>{chat.runningStep.detail}</span>}
      </div>}
      {connected && chat.backgroundRunning && !running && <div className="dd-run-step" role="status">
        <span>后台任务仍在运行</span>
        {caps.queue && hasDraft && <button type="button" className="dd-chip" disabled={queueBlocked}
          onClick={() => void submit('queue')}><QueueIcon size={15} />排队</button>}
      </div>}
      {connected && chat.stopHint && <p className="dd-notice" role="status">{chat.stopHint}</p>}
      {chat.pendingQueue && !chat.waitingDelivery?.some(item => item.id === chat.pendingQueue?.id) &&
        <QueuedMessage key={chat.pendingQueue.id} message={chat.pendingQueue} />}
      {Boolean(chat.waitingDelivery?.length) && <div className="dd-delivery-list">
      {chat.waitingDelivery?.map(item => item.status === 'appended' ? <QueuedMessage key={item.id} message={item} />
        : <div className="dd-queued-message" key={item.id}>
        {item.text ? <details>
          <summary><QueueIcon size={15} /><strong>已提交排队</strong><span>{item.text}</span><ChevronDown size={14} /></summary>
          <p className="dd-queued-text">{item.text}</p>
        </details> : <div className="dd-queued-status"><QueueIcon size={15} /><strong>已提交排队</strong>
          <span>等待原对话空闲</span></div>}
        <div className="dd-queue-actions">
          <button type="button" className="dd-chip" data-tone="primary"
            disabled={!ready || !actions.updateQueue || !!chat.updatingQueue || waiting}
            onClick={() => void actions.updateQueue?.(item.id, 'send_now')}>
            <SteerIcon size={15} />{chat.updatingQueue === item.id ? '处理中…' : '立即发送'}</button>
          <button type="button" className="dd-chip" disabled={!ready || !actions.updateQueue || !!chat.updatingQueue}
            onClick={() => void actions.updateQueue?.(item.id, 'cancel')}>取消排队</button>
        </div>
      </div>)}
      </div>}
      {Boolean(chat.outbox?.length) && <section className="dd-outbox" aria-label="手机待发送">
        {chat.outbox!.map(item => <button type="button" className="dd-outbox-bubble" key={item.id}
          disabled={item.attempted && !item.error}
          onClick={() => actions.cancelOutbox?.(item.id)}>
          <small>{item.error ?? (item.intent.kind === 'stop' ? '等待连接后停止' :
            item.intent.kind === 'message' ? '待发送' : '待提交回复')}
          {' · '}{item.attempted && !item.error ? '正在核对' : item.error ? '轻点移除' : '轻点取消'}</small>
          {item.intent.kind === 'message' && <span>{item.intent.text || '图片'}{item.intent.images.length > 0 && item.intent.text ? ' · 含图片' : ''}</span>}
        </button>)}
      </section>}
      {settings?.error && caps.send && <div className="dd-model-error" role="status">
        <span>{settings.error}</span><button type="button" className="dd-detail-retry" onClick={settings.reload}>重试</button>
      </div>}
      {settings && !settings.error && caps.send && (settings.effortHint || (changedWhileRunning && running)) &&
        <div className="dd-model-error" role="status">
          {settings.effortHint ?? '所选设置将在下一次直接发送时生效。'}
        </div>}
      {(images.length > 0 || preparingImages) && <div className="dd-draft-tray">
        {images.length > 0 && chat.imageOrigin && <div className="dd-draft-images" aria-label="待发送的图片">
          {images.map(image => <DraftImagePreview key={image.id} image={image} origin={chat.imageOrigin!} threadId={chat.thread.id}
            provider={chat.thread.ref.provider}
            disabled={Boolean(working || chat.uncertain)} remove={() => actions.removeImage?.(image.id)} />)}
        </div>}
        {images.length > 0 && <small className="dd-image-hint">大图或多图会按需等比压缩</small>}
        {preparingImages && <small className="dd-image-hint" role="status">正在准备图片…</small>}
      </div>}
      {actions.addImages && <input ref={imageInput} type="file" accept="image/*" multiple hidden onChange={async event => {
        const files = Array.from(event.currentTarget.files ?? []);
        event.currentTarget.value = '';
        if (!files.length) return;
        setLocalError('');
        setPreparingImages(true);
        try { await actions.addImages!(files); }
        catch (error) { setLocalError(error instanceof Error ? error.message : '无法保存图片草稿，请重新选择。'); }
        finally { setPreparingImages(false); }
      }} />}
      <div className="dd-composer">
        <ComposerPet
          state={petState}
          hidden={petTucked}
          onOpenButler={openButlerFromChat}
        />
        <div
          className="dd-composer-row"
          data-provider={claude ? 'claude' : undefined}
          data-butler-inline={showInlineButler ? 'true' : undefined}
        >
          <button
            type="button"
            className="dd-round dd-composer-plus"
            aria-label="添加与本对话设置"
            aria-haspopup="dialog"
            data-alert={usageAlert || undefined}
            onClick={() => setQuickSheetOpen(true)}
          >
            <PlusIcon size={18} />
            {usageAlert && <span className="dd-plus-alert-dot" data-tone={usageAlert} aria-hidden="true" />}
          </button>
          {showInlineButler && (
            <ButlerDockTrigger state={petState} onOpenButler={openButlerFromChat} />
          )}
          <textarea
            ref={area}
            rows={1}
            value={draft}
            placeholder={caps.send || handoffSnapshot ? '发消息…' : antigravity && showNativeRequests ? '请先处理上方请求'
              : chat.draftPlaceholder ?? '这个对话暂时只能阅读'}
            disabled={!canSend && !chat.draftPlaceholder && !actions.draftChanged}
            onChange={event => { setDraft(event.currentTarget.value); actions.draftChanged?.(event.currentTarget.value); }}
          />
          {(!running && (canSend || handoffSnapshot) || running && (canStop || hasDraft && (caps.queue || caps.steer || defer)) || waitingOutbox) && <button type="button" className="dd-send"
            aria-label={waitingOutbox && !hasDraft ? '等待发送' : isStop ? stopLabel : running ? (queueByDefault ? '排队发送' : chat.steerLabel ?? '立即引导')
              : handoffSnapshot ? '确认接续' : '发送'}
            data-ready={hasDraft && !sendDisabled} data-stop={isStop} aria-busy={waitingOutbox || sending}
            disabled={Boolean(sendDisabled)}
            onClick={() => isStop ? actions.stop() : void submit(running ? (queueByDefault ? 'queue' : 'steer') : 'idle')}>
            {waitingOutbox || sending ? <span className="dd-send-spinner" aria-hidden="true" /> : isStop ? <StopIcon size={16} /> : <SendIcon size={18} />}
          </button>}
        </div>
      </div>
    </div>

    {chat.showUsage !== false && claude && <ClaudeUsageView
      usage={claude.usage}
      contextUsage={chat.contextUsage}
      quota={account?.claudeQuota}
      readFailed={account?.quotaReadFailed}
      openSignal={usageOpenSignal}
      renderTrigger={false}
    />}
    {chat.showUsage !== false && !claude && <ChatUsage
      usage={chat.contextUsage}
      provider={chat.thread.agent}
      invocation={chat.lastInvocation}
      accountQuota={chat.accountQuota}
      accountQuotaReadFailed={chat.accountQuotaReadFailed}
      account={account}
      openSignal={usageOpenSignal}
      renderTrigger={false}
    />}

    {quickSheetOpen && <ChoiceSheet title="添加与本对话设置" onClose={() => setQuickSheetOpen(false)}>
      <div className="dd-quick-grid">
        <button type="button" className="dd-quick-tile"
          disabled={!actions.addImages || attachDisabled}
          onClick={() => { setQuickSheetOpen(false); imageInput.current?.click(); }}>
          <span className="dd-quick-tile-icon" aria-hidden="true"><PhotoTileIcon /></span>
          <span>添加图片</span>
        </button>
        <button type="button" className="dd-quick-tile"
          disabled={!connected || !actions.refresh}
          onClick={() => { setQuickSheetOpen(false); actions.refresh?.(); }}>
          <span className="dd-quick-tile-icon" aria-hidden="true"><RefreshIcon size={20} /></span>
          <span>刷新同步</span>
        </button>
        <button type="button" className="dd-quick-tile"
          disabled={chat.showUsage === false}
          onClick={openUsageFromQuickSheet}>
          <span className="dd-quick-tile-icon" aria-hidden="true"><UsageTileIcon /></span>
          <span>用量明细</span>
        </button>
        <button type="button" className="dd-quick-tile dd-quick-tile-hero"
          disabled={!onAskButler}
          onClick={() => { setQuickSheetOpen(false); onAskButler?.(intro ? undefined : chat.thread); }}>
          <span className="dd-quick-tile-icon" aria-hidden="true"><SparkIcon size={20} /></span>
          <span>问问管家</span>
        </button>
      </div>

      {chat.showUsage !== false && <div className="dd-quick-group dd-quick-usage-card">
        <div className="dd-quick-usage-row">
          <div className="dd-quick-usage-rings">
            <UsageRings
              usage={chat.contextUsage}
              quota={usageQuotaRing}
              openLabel={usageOpenLabel}
              onOpen={openUsageFromQuickSheet}
            />
          </div>
          <button type="button" className="dd-quick-usage-summary" onClick={openUsageFromQuickSheet}>
            <div className="dd-quick-row-label">
              <strong>上下文与额度</strong>
              <small className="dd-quick-usage-readout">{telemetryText || '上下文暂未上报 · 查看明细'}</small>
            </div>
            <ChevronRight size={15} className="dd-option-chevron" />
          </button>
        </div>
      </div>}

      <div className="dd-quick-group">
        {!intro && <div className="dd-quick-row dd-quick-row-session">
          <div className="dd-quick-row-label">
            <div className="dd-quick-session-head">
              <strong>当前会话</strong>
              <span className="dd-quick-row-value dd-quick-id">#{chat.thread.ref.conversationId.slice(0, 8)}</span>
            </div>
            {chat.thread.title && <p className="dd-quick-session-title">{chat.thread.title}</p>}
            <small>{[agentName, chat.thread.project && chat.thread.project !== agentName ? chat.thread.project : ''].filter(Boolean).join(' · ')}</small>
          </div>
        </div>}
        <button type="button" className="dd-quick-row dd-quick-row-btn" aria-label="回到工作台"
          onClick={() => { setQuickSheetOpen(false); onHome(); }}>
          <span className="dd-quick-row-icon" aria-hidden="true"><HomeIcon size={16} /></span>
          <div className="dd-quick-row-label">
            <strong>回到工作台</strong>
            <small>返回首页查看所有工具与动态</small>
          </div>
          <ChevronRight size={15} className="dd-option-chevron" />
        </button>
        {!intro && claude && <button type="button" className="dd-quick-row dd-quick-row-btn"
          onClick={() => { setQuickSheetOpen(false); setSessionOpen(true); }}>
          <div className="dd-quick-row-label">
            <strong>连接通道</strong>
            <small>Claude 会话与交接</small>
          </div>
          <span className="dd-quick-row-value">
            {claude.route === 'desktop' ? '桌面直连' : claude.route === 'cli' ? 'WSL CLI' : '查看详情'}
            <ChevronRight size={15} />
          </span>
        </button>}
        <div className="dd-quick-row">
          <div className="dd-quick-row-label">
            <strong>外观主题</strong>
            <small>{themeResolved === 'light' ? '浅色 · 晨雾玻璃' : '深色 · 深岩玻璃'}</small>
          </div>
          <div className="dd-theme-seg" role="group" aria-label="浅色或深色主题">
            <button type="button" aria-pressed={themeResolved === 'light'} onClick={() => setThemeMode('light')}>浅色</button>
            <button type="button" aria-pressed={themeResolved === 'dark'} onClick={() => setThemeMode('dark')}>深色</button>
          </div>
        </div>
      </div>
    </ChoiceSheet>}

    {picker === 'codex' && settings && <ModelSheet settings={settings} focus="model"
      onChanged={() => setChangedWhileRunning(running)} onClose={() => setPicker(undefined)} />}

    {picker === 'claude-unified' && claude && nextModel &&
      <ChoiceSheet title="模型与推理" onClose={() => setPicker(undefined)}>
        <section className="dd-model-options" aria-label="模型">
          <h3 className="dd-claude-model-heading">
            <span>模型{nextModel.observedLabel ? ' · 上次 ' + nextModel.observedLabel : ''}</span>
            {nextModel.options.length > 4 && <span>{nextModel.options.length} 项 · 滑动查看</span>}
          </h3>
          <div className="dd-sheet-group">
            <div className="dd-model-list">
              {nextModel.options.map(({ id, label }) => {
                const active = nextModel.selected === id;
                const follows = id === CLAUDE_FOLLOW;
                const caption = follows ? '跟随桌面' : claudeModelLabel(id, label, nextModel.options);
                const detail = follows ? 'Claude CLI 默认' + (nextModel.desktopLabel ? ' · ' + nextModel.desktopLabel : '')
                  : id && id !== caption ? id : undefined;
                return <button type="button" className="dd-model-option" key={id} autoFocus={active}
                  aria-pressed={active} disabled={claudeSettingsBlocked} onClick={() => void selectNextModel(id)}>
                  <span className="dd-option-body"><strong>{caption}</strong>{detail && <small>{detail}</small>}</span>
                  {active && <span aria-hidden="true" className="dd-choice-tick">✓</span>}
                </button>;
              })}
            </div>
          </div>
          {nextModel.modelHint && <small className="dd-persistent-note">{nextModel.modelHint}</small>}
        </section>
        {hasClaudeEffortPicker && <section className="dd-effort-options" aria-label="推理强度">
          <h3>推理强度{nextModel.following && nextModel.desktopEffort ? ' · 电脑默认 ' + claudeEffortLabels[nextModel.desktopEffort] : ''}</h3>
          <div className="dd-effort-segments">{claudeEffortOptions?.map(effort => <button type="button" key={effort}
            aria-pressed={claudeEffort === effort} disabled={claudeSettingsBlocked}
            onClick={() => actions.selectClaudeEffort?.(effort)}>
            {effort === 'default' ? '跟随桌面' : claudeEffortLabels[effort]}
          </button>)}</div>
        </section>}
        <footer className="dd-choice-footer"><small>下一轮生效</small>
          <button type="button" className="dd-primary" onClick={() => setPicker(undefined)}>完成</button>
        </footer>
      </ChoiceSheet>}

    {picker === 'ag-unified' && antigravity && nextModel &&
      <ChoiceSheet title="模型与推理" onClose={() => setPicker(undefined)}>
        <section className="dd-model-options" aria-label="模型">
          <h3>模型</h3>
          <div className="dd-sheet-group">
            <div className="dd-model-list">
              {families.map(item => {
                const active = nextModel.following ? !item.key : family?.key === item.key;
                return <button type="button" className="dd-model-option" key={item.key}
                  autoFocus={active}
                  aria-pressed={active}
                  disabled={Boolean(antigravityModelBlocked)}
                  onClick={() => {
                    const target = item.variants.find(candidate => candidate.id === variant?.id)
                      ?? item.variants.find(candidate => candidate.effort === variant?.effort)
                      ?? item.variants.find(candidate => candidate.effort === 'Medium') ?? item.variants[0];
                    void selectNextModel(target.id);
                  }}>
                  <span className="dd-option-body"><strong>{item.variants.length > 1 ? item.label : item.variants[0].label}</strong>
                    {!item.key && nextModel.desktopLabel && <small aria-hidden="true">{nextModel.desktopLabel}</small>}
                  </span>
                  {active && <span aria-hidden="true" className="dd-choice-tick">✓</span>}
                </button>;
              })}
            </div>
          </div>
        </section>
        {hasEffortPicker && family && <section className="dd-effort-options" aria-label="推理强度">
          <h3>推理强度</h3>
          <div className="dd-effort-segments">
            {family.variants.map(item => <button type="button" key={item.id}
              aria-pressed={variant?.id === item.id}
              disabled={Boolean(antigravityModelBlocked)}
              onClick={() => void selectNextModel(item.id)}>
              {item.effort ?? '默认'}
            </button>)}
          </div>
        </section>}
        <footer className="dd-choice-footer"><small>下一轮生效</small>
          <button type="button" className="dd-primary" onClick={() => setPicker(undefined)}>完成</button>
        </footer>
      </ChoiceSheet>}
  </div>;
}
