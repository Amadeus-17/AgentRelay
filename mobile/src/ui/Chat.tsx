import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ClaudeApproval } from './ClaudeApproval';
import { claudeModelLabel } from '../claude-model-label';
import type { ClaudeEffort } from '../../../gateway/src/shared/claude';
import { ApprovalDock } from '../../../gateway/src/client/components/ApprovalDock';
import { ChoiceSheet } from './ChoiceSheet';
import { ModelSheet } from './ModelSheet';
import { PageBar } from './PageBar';
import { ChatHistory } from './ChatHistory';
import { GatewayRestartBanner } from './GatewayRestartBanner';
import { QuestionCard } from '../../../gateway/src/client/components/QuestionDock';
import { ClaudeUsageView } from './ClaudeUsageView';
import { ClaudeSessionView } from './ClaudeSessionView';
import { ChatUsage } from './ChatUsage';
import { DraftImagePreview } from './DraftImages';
import { maxAntigravityImages, maxImages } from '../codex-images';
import { antigravityModelFamilies } from '../antigravity-models';
import { conversationKey } from '../conversation-ref';
import { elapsed } from './format';
import { AgentGlyph, ChevronDown, FolderIcon, HomeIcon, PlusIcon, QueueIcon, SendIcon, ShieldIcon, SidebarIcon, SteerIcon, StopIcon } from './icons';
import type { AgentCardModel, ChatActions, ChatModel, LinkInfo, QueuedMessageModel, SendMode } from './types';
import './chat.css';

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

function Choice({ name, label, disabled, onOpen }: {
  name: '模型' | '推理强度' | '初始模型' | '下一轮模型'; label: string; disabled: boolean; onOpen: () => void;
}) {
  const compactLabel = name === '模型'
    ? label.replace(/^(?:openai\/)?gpt-(?=\d)/i, '').replace(/^Claude (?=Sonnet|Opus|Haiku)/i, '')
    : label.replace(/^推理\s+/, '');
  const kind = name === '模型' ? 'model' : name === '推理强度' ? 'effort' : 'initial-model';
  return <button type="button" className="dd-mini dd-model-control" data-choice={kind}
    disabled={disabled} aria-label={name} aria-haspopup="dialog" title={label} onClick={onOpen}>
    <span>{compactLabel}</span><ChevronDown size={13} />
  </button>;
}

const claudeEffortLabels: Record<ClaudeEffort, string> = {
  default: '默认', low: '低', medium: '中', high: '高', xhigh: '极高', max: '最高',
};

interface ChatProps {
  chat: ChatModel;
  actions: ChatActions;
  link: LinkInfo;
  agents: AgentCardModel[];
  onOpenDrawer: () => void;
  onHome: () => void;
  onNewThread?: () => void;
  intro?: ReactNode;
}

export function Chat(props: ChatProps) {
  return <Conversation key={conversationKey(props.chat.thread.ref)} {...props} />;
}

function Conversation({ chat, actions, link, agents, onOpenDrawer, onHome, onNewThread, intro }: ChatProps) {
  const [draft, setDraft] = useState(chat.draft ?? '');
  const [sending, setSending] = useState(false);
  const [localError, setLocalError] = useState('');
  const [changedWhileRunning, setChangedWhileRunning] = useState(false);
  const [picker, setPicker] = useState<'model' | 'effort' | 'ag-model' | 'ag-effort' | 'next-model' | 'claude-effort'>();
  const [handoffPrompt, setHandoffPrompt] = useState<string>();
  const [sessionOpen, setSessionOpen] = useState(false);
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
  const imageLimit = antigravity ? maxAntigravityImages : maxImages;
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
  const queueByDefault = !chat.persistentTurn && (caps.queue || defer);
  const defaultSendBlocked = running && queueByDefault ? queueBlocked : blocked;
  const canSend = caps.send || defer;
  const handoffSnapshot = !claude?.handoffConfirmed && actions.confirmClaudeHandoff ? claude?.handoffSnapshot : undefined;
  const isStop = running && !hasDraft && canStop && !waitingOutbox;
  const sendDisabled = isStop ? stopBlocked :
    defaultSendBlocked || !hasDraft || (running ? !(caps.queue || caps.steer || defer) : !canSend && !handoffSnapshot);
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

  useEffect(() => {
    if (!handoffSnapshot || !ready || handoffPrompt && handoffPrompt !== handoffSnapshot) setHandoffPrompt(undefined);
    else if (!blocked && !claude?.released && !handoffShown.current && !picker && !sessionOpen) {
      handoffShown.current = true;
      setHandoffPrompt(handoffSnapshot);
    }
  }, [blocked, claude?.released, handoffPrompt, handoffSnapshot, picker, ready, sessionOpen]);

  useEffect(() => { if (!running) setChangedWhileRunning(false); }, [running]);
  useEffect(() => {
    if ((picker === 'ag-model' || picker === 'next-model') && !nextModel || picker === 'ag-effort' && !hasEffortPicker ||
      picker === 'claude-effort' && !hasClaudeEffortPicker) setPicker(undefined);
  }, [hasClaudeEffortPicker, hasEffortPicker, nextModel, picker]);

  useEffect(() => {
    if (chat.draft !== undefined) setDraft(chat.draft);
  }, [chat.draft]);

  useLayoutEffect(() => {
    const el = area.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = Math.min(160, el.scrollHeight) + 'px';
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
      setPicker(undefined);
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

  return <div className="dd-chat">
    {intro ? <PageBar title="新对话" backLabel="回到工作台" onBack={onHome} actions={
      <button type="button" className="dd-icon-btn" aria-label="全部对话" onClick={onOpenDrawer}><SidebarIcon size={20} /></button>
    } /> : <div className="dd-chat-top">
      <button type="button" className="dd-icon-btn" aria-label="全部对话" onClick={onOpenDrawer}><SidebarIcon /></button>
      <div className="dd-agent-switch" aria-label={agentName}>
        <span className="dd-icon-btn" data-active="true"><AgentGlyph agent={chat.thread.agent} /></span>
      </div>
      <span className="dd-spacer" />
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
      <span className="dd-pill" title={desktopUnavailable ? `已连接 ${link.computer ?? '网关'}，等待 Codex Desktop` : undefined}>
        <span className="dd-dot" data-state={desktopUnavailable ? 'reconnecting' : shownLink} />{desktopUnavailable ? 'Codex 未就绪' : link.syncing ? '正在同步' : shownLink === 'connected' ? (link.via ?? '已连接')
        : shownLink === 'reconnecting' ? '重新连接中' : shownLink === 'offline' ? '已断开' : '连接中'}</span>
    </div>

    {!intro && claude && <ClaudeSessionView chat={chat} actions={actions} blocked={Boolean(blocked)} open={sessionOpen} onOpenChange={setSessionOpen} />}
    {handoffPrompt && handoffPrompt === handoffSnapshot && ready && <ChoiceSheet title="从手机接续会话" onClose={() => setHandoffPrompt(undefined)}>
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
      <ChatHistory conversationRef={chat.thread.ref} cwd={chat.thread.cwd} messages={chat.messages} agent={chat.thread.agent} agentName={agentName}
      hasOlder={chat.hasOlder} loadingOlder={chat.loadingOlder} loading={chat.loading} ready={chat.ready ?? !chat.loading}
      loadOlder={actions.loadOlder} loadDetails={actions.loadDetails} />)}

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
      {claude && actions.respondClaude && claude.requests.map(request => <ClaudeApproval key={request.id}
        request={request} disabled={Boolean(blocked || !caps.approve)} respond={actions.respondClaude!} report={report} />)}
      {antigravity && waiting && !showNativeRequests &&
        <div className="dd-approval" role="status"><h4><ShieldIcon size={17} />等待桌面处理</h4>
          <p className="dd-desktop-action">请在电脑上的 Antigravity 处理。</p>
        </div>}
      {previewRequest && <div className="dd-approval" role="alertdialog" aria-label="需要你的批准">
        <h4><ShieldIcon size={17} />{previewRequest.title}</h4>
        {previewRequest.detail && <pre>{previewRequest.detail}</pre>}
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
      {connected && chat.backgroundRunning && !running && <div className="dd-run-step" role="status">后台任务仍在运行</div>}
      {connected && chat.stopHint && <p className="dd-notice" role="status">{chat.stopHint}</p>}
      {chat.pendingQueue && <QueuedMessage key={chat.pendingQueue.id} message={chat.pendingQueue} />}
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
      <div className="dd-composer">
        {images.length > 0 && chat.imageOrigin && <div className="dd-draft-images" aria-label="待发送的图片">
          {images.map(image => <DraftImagePreview key={image.id} image={image} origin={chat.imageOrigin!} threadId={chat.thread.id}
            provider={chat.thread.ref.provider}
            disabled={Boolean(working || chat.uncertain)} remove={() => actions.removeImage?.(image.id)} />)}
        </div>}
        {images.length > 0 && <small className="dd-image-hint">大图或多图会按需等比压缩</small>}
        {preparingImages && <small role="status">正在准备图片…</small>}
        <textarea ref={area} rows={1} value={draft}
          placeholder={caps.send || handoffSnapshot ? '发消息…' : antigravity && showNativeRequests ? '请先处理上方请求'
            : chat.draftPlaceholder ?? '这个对话暂时只能阅读'}
          disabled={!canSend && !chat.draftPlaceholder && !actions.draftChanged} onChange={event => { setDraft(event.currentTarget.value); actions.draftChanged?.(event.currentTarget.value); }} />
        <div className="dd-composer-row" data-provider={claude ? 'claude' : undefined}>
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
              disabled={!caps.send || working || chat.uncertain || images.length >= imageLimit}
              onClick={() => imageInput.current?.click()}><PlusIcon size={16} /></button>
          </>}
          {settings ? <>
            <Choice name="模型" label={settings.modelLabel} disabled={Boolean(modelDisabled || settings.models.length < 2)}
              onOpen={() => setPicker('model')} />
            <Choice name="推理强度" label={settings.effortLabel} disabled={Boolean(modelDisabled || settings.models.length < 2)}
              onOpen={() => setPicker('effort')} />
          </> : <>
            {nextModel ? (claude ? <Choice name="下一轮模型" label={claudeModelLabel(nextModel.selected, nextModel.label, nextModel.options)} disabled={claudeSettingsBlocked}
              onOpen={() => setPicker('next-model')} /> : <Choice name="模型" label={hasEffortPicker ? family!.label : variant?.label ?? nextModel.label}
              disabled={Boolean(antigravityModelBlocked)} onOpen={() => setPicker('ag-model')} />)
              : actions.openInitialModel && chat.model ? <Choice name="初始模型" label={chat.model}
              disabled={!connected || Boolean(working || chat.uncertain)} onOpen={actions.openInitialModel} />
              : chat.thread.agent === 'antigravity' && !intro ? <span className="dd-mini dd-observed-model"
                title={chat.model ?? '模型未知'}>
                <span>{chat.model ?? '模型未知'}</span>
              </span> : chat.model && <span className="dd-mini"><span>{claude ? claudeModelLabel('', chat.model) : chat.model}</span></span>}
            {hasEffortPicker && <Choice name="推理强度" label={variant?.effort ?? '默认'}
              disabled={Boolean(antigravityModelBlocked)} onOpen={() => setPicker('ag-effort')} />}
            {chat.effort && <span className="dd-mini"><span>{chat.effort}</span></span>}
          </>}
          {hasClaudeEffortPicker && <Choice name="推理强度" label={claudeEffortLabels[claudeEffort]}
            disabled={claudeSettingsBlocked} onOpen={() => setPicker('claude-effort')} />}
          <span className="dd-spacer" />
          {chat.showUsage !== false && claude && <ClaudeUsageView usage={claude.usage} contextUsage={chat.contextUsage} quota={account?.claudeQuota}
            readFailed={account?.quotaReadFailed} />}
          {chat.showUsage !== false && !claude && <ChatUsage usage={chat.contextUsage} provider={chat.thread.agent} invocation={chat.lastInvocation}
            accountQuota={chat.accountQuota} accountQuotaReadFailed={chat.accountQuotaReadFailed} account={account} />}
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
    {(picker === 'model' || picker === 'effort') && settings && <ModelSheet settings={settings} focus={picker}
      onChanged={() => setChangedWhileRunning(running)} onClose={() => setPicker(undefined)} />}
    {picker === 'claude-effort' && hasClaudeEffortPicker && <ChoiceSheet title="推理强度" onClose={() => setPicker(undefined)}>
      <div className="dd-effort-segments">{claudeEffortOptions?.map(effort => <button type="button" key={effort}
        aria-pressed={claudeEffort === effort} disabled={claudeSettingsBlocked} onClick={() => actions.selectClaudeEffort?.(effort)}>
        {claudeEffortLabels[effort]}
      </button>)}</div>
      <footer className="dd-choice-footer"><small>下一轮生效</small>
        <button type="button" className="dd-primary" onClick={() => setPicker(undefined)}>完成</button>
      </footer>
    </ChoiceSheet>}
    {picker === 'next-model' && claude && nextModel && <ChoiceSheet title="下一轮模型" onClose={() => setPicker(undefined)}>
      <div className="dd-model-list">
        {nextModel.options.map(({ id, label }) => <button type="button" className="dd-model-option" key={id}
          aria-pressed={nextModel.selected === id} disabled={claudeSettingsBlocked} onClick={() => void selectNextModel(id)}>
          <strong>{claudeModelLabel(id, label, nextModel.options)}</strong>
          {nextModel.selected === id && <span aria-hidden="true" className="dd-choice-tick">✓</span>}
        </button>)}
      </div>
    </ChoiceSheet>}
    {picker === 'ag-model' && nextModel && <ChoiceSheet title="模型" onClose={() => setPicker(undefined)}>
      <div className="dd-model-list">
        {families.map(item => <button type="button" className="dd-model-option" key={item.key}
          aria-pressed={family?.key === item.key} disabled={Boolean(antigravityModelBlocked)} onClick={() => {
            const target = item.variants.find(candidate => candidate.id === variant?.id)
              ?? item.variants.find(candidate => candidate.effort === variant?.effort)
              ?? item.variants.find(candidate => candidate.effort === 'Medium') ?? item.variants[0];
            void selectNextModel(target.id);
          }}>
          <strong>{item.variants.length > 1 ? item.label : item.variants[0].label}</strong>
          {family?.key === item.key && <span aria-hidden="true" className="dd-choice-tick">✓</span>}
        </button>)}
      </div>
    </ChoiceSheet>}
    {picker === 'ag-effort' && family && <ChoiceSheet title="推理强度" onClose={() => setPicker(undefined)}>
      <div className="dd-model-list">
        {family.variants.map(item => <button type="button" className="dd-model-option" key={item.id}
          aria-pressed={variant?.id === item.id} disabled={Boolean(antigravityModelBlocked)} onClick={() => void selectNextModel(item.id)}>
          <strong>{item.effort ?? '默认'}</strong>{variant?.id === item.id && <span aria-hidden="true" className="dd-choice-tick">✓</span>}
        </button>)}
      </div>
    </ChoiceSheet>}
  </div>;
}
