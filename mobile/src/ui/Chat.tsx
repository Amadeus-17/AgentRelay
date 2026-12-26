import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { ApprovalDock } from '../../../gateway/src/client/components/ApprovalDock';
import { ChoiceSheet } from './ChoiceSheet';
import { ModelSheet } from './ModelSheet';
import { PageBar } from './PageBar';
import { ChatHistory } from './ChatHistory';
import { GatewayRestartBanner } from './GatewayRestartBanner';
import { QuestionCard } from '../../../gateway/src/client/components/QuestionDock';
import { ChatUsage } from './ChatUsage';
import { DraftImagePreview } from './DraftImages';
import { maxImages } from '../codex-images';
import { conversationKey } from '../conversation-ref';
import { elapsed } from './format';
import { AgentGlyph, ChevronDown, FolderIcon, HomeIcon, PlusIcon, QueueIcon, SendIcon, ShieldIcon, SidebarIcon, SteerIcon, StopIcon } from './icons';
import type { AgentCardModel, ChatActions, ChatModel, LinkInfo, QueuedMessageModel, SendMode } from './types';
import './chat.css';

function RunningLabel({ hasDraft, agentName, startedAt, compact }: { hasDraft: boolean; agentName: string; startedAt?: number; compact?: boolean }) {
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!startedAt || hasDraft) return;
    const timer = window.setInterval(() => setTick(value => value + 1), 1000);
    return () => window.clearInterval(timer);
  }, [hasDraft, startedAt]);
  return <span className="dd-run-label">{compact ? `运行中${startedAt && !hasDraft ? ` · ${elapsed(startedAt)}` : ''}` :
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
  const compactLabel = name === '模型' ? label.replace(/^(?:openai\/)?gpt-(?=\d)/i, '') : label.replace(/^推理\s+/, '');
  const kind = name === '模型' ? 'model' : name === '推理强度' ? 'effort' : 'initial-model';
  return <button type="button" className="dd-mini dd-model-control" data-choice={kind}
    disabled={disabled} aria-label={name} aria-haspopup="dialog" title={label} onClick={onOpen}>
    <span>{compactLabel}</span><ChevronDown size={13} />
  </button>;
}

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
  const [picker, setPicker] = useState<'model' | 'effort' | 'next-model'>();
  const [changingModel, setChangingModel] = useState(false);
  const modelRequest = useRef(false);
  const area = useRef<HTMLTextAreaElement>(null);
  const imageInput = useRef<HTMLInputElement>(null);
  const [preparingImages, setPreparingImages] = useState(false);
  const agentName = agents.find(agent => agent.id === chat.thread.agent)?.name ?? 'Codex';
  const antigravity = chat.thread.agent === 'antigravity';
  const waiting = antigravity && chat.thread.state === 'waiting';
  const running = chat.running && !waiting;
  const caps = chat.capabilities;
  const images = chat.draftImages ?? [];
  const hasDraft = draft.trim().length > 0 || images.length > 0;
  const connected = link.phase === 'connected';
  // Labels follow the smoothed state; sending and controls still follow the real one.
  const shownLink = link.display ?? link.phase;
  const ready = connected && !link.restarting && (chat.ready ?? !chat.loading);
  const working = changingModel || preparingImages || sending || chat.working;
  const blocked = !ready || working || chat.uncertain;
  const queueBlocked = blocked || Boolean(chat.pendingQueue);
  const stopLabel = chat.stopLabel ?? '停止';
  const waitingNativeStop = waiting && caps.stop && stopLabel === '立即停止';
  const showNativeRequests = Boolean(caps.approve && chat.nativeRequests?.length && actions.respond);
  const nativeRequestBlocked = antigravity ? !ready || chat.uncertain : blocked;
  const stopBlocked = chat.stopBlocked === undefined ? (waitingNativeStop ? nativeRequestBlocked : blocked)
    : !ready || (!antigravity && sending) || chat.stopBlocked;
  const previewRequest = caps.approve && chat.nativeRequests === undefined ? chat.requests[0] : undefined;
  const defaultSendBlocked = running && caps.queue ? queueBlocked : blocked;
  const sendDisabled = running && !hasDraft ? stopBlocked || !caps.stop :
    defaultSendBlocked || (running ? !(caps.queue || caps.steer) : !hasDraft || !caps.send);
  const settings = chat.modelSettings;
  const nextModel = chat.nextModel?.options.length && actions.selectNextModel ? chat.nextModel : undefined;
  const modelDisabled = !caps.send || !ready;

  useEffect(() => { if (!running) setChangedWhileRunning(false); }, [running]);
  useEffect(() => { if (picker === 'next-model' && !nextModel) setPicker(undefined); }, [nextModel, picker]);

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
    if (modelRequest.current || blocked || !nextModel?.options.some(option => option.id === id) || !actions.selectNextModel) return;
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
      <span className="dd-pill"><span className="dd-dot" data-state={shownLink} />{shownLink === 'connected' ? (link.via ?? '已连接')
        : shownLink === 'reconnecting' ? '重新连接中' : shownLink === 'offline' ? '已断开' : '连接中'}</span>
    </div>

    <GatewayRestartBanner phase={link.restarting} />
    {intro ?? (chat.error && !chat.ready && !chat.messages.length ? <div className="dd-chat-scroll" /> :
      <ChatHistory conversationRef={chat.thread.ref} cwd={chat.thread.cwd} messages={chat.messages} agent={chat.thread.agent} agentName={agentName}
      hasOlder={chat.hasOlder} loadingOlder={chat.loadingOlder} loading={chat.loading} ready={chat.ready ?? !chat.loading}
      loadOlder={actions.loadOlder} loadDetails={actions.loadDetails} />)}

    <div className="dd-dock">
      {(chat.error || localError) && <p className="dd-notice" data-tone="error" role="alert">{chat.error || localError}</p>}
      {chat.error && !chat.ready && connected && actions.refresh && <button type="button" className="dd-chip" onClick={actions.refresh}>重新读取</button>}
      {chat.uncertain && <div className="dd-draft-confirm">
        <p className="dd-notice">{chat.notice || '上次操作的结果还没确认，草稿已保留。请先在电脑上核对。'}</p>
        {actions.acknowledgeDraft && <button type="button" className="dd-chip" disabled={working} onClick={actions.acknowledgeDraft}>我已在电脑上核对</button>}
      </div>}
      {!chat.error && !localError && !chat.uncertain && chat.notice && <p className="dd-notice" role="status">{chat.notice}</p>}
      {caps.send && actions.answerAsyncQuestion && Boolean(chat.asyncQuestions?.length) &&
        <div className="dd-chat-native-requests"><section className="approval-dock" aria-label="等待回答的问题">
          {chat.asyncQuestions!.map(group => <div key={group.id} id={'dd-question-' + group.id} tabIndex={-1}>
            <QuestionCard group={group} disabled={Boolean(blocked)}
              onSubmit={text => actions.answerAsyncQuestion!(group, text)} onError={report} />
          </div>)}
        </section></div>}
      {showNativeRequests && <fieldset className="dd-chat-native-requests" disabled={nativeRequestBlocked}>
        <ApprovalDock agentName={agentName} singleRequestDecisions={antigravity} requests={chat.nativeRequests!}
          onRespond={(request, result) => actions.respond!(request.requestId, result)} onError={report} />
      </fieldset>}
      {waiting && !showNativeRequests &&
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
      {(running || waitingNativeStop) && <div className="dd-run">
        {running && <>
          <span className="dd-dot" data-state="running" />
          <RunningLabel hasDraft={hasDraft} agentName={agentName} compact={antigravity}
            startedAt={!connected && antigravity ? undefined : chat.runningSince} />
          <span className="dd-spacer" />
        </>}
        <span className="dd-run-actions">
          {running && hasDraft && <>
            {caps.queue && <button type="button" className="dd-chip" disabled={queueBlocked} onClick={() => void submit('queue')}><QueueIcon size={15} />排队</button>}
            {caps.steer && <button type="button" className="dd-chip" data-tone="primary" disabled={blocked} onClick={() => void submit('steer')}><SteerIcon size={15} />{chat.steerLabel ?? '立即引导'}</button>}
          </>}
          {caps.stop && (!hasDraft || chat.stopLabel) && <button type="button" className="dd-chip" data-tone="stop"
            disabled={stopBlocked} onClick={actions.stop}><StopIcon size={14} />{stopLabel}</button>}
        </span>
      </div>}
      {connected && running && chat.runningStep && <div className="dd-run-step" role="status" aria-label="当前步骤">
        <strong>{chat.runningStep.label}</strong>{chat.runningStep.detail && <span>{chat.runningStep.detail}</span>}
      </div>}
      {connected && chat.stopHint && <p className="dd-notice" role="status">{chat.stopHint}</p>}
      {chat.pendingQueue && <QueuedMessage key={chat.pendingQueue.id} message={chat.pendingQueue} />}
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
            disabled={Boolean(working || chat.uncertain)} remove={() => actions.removeImage?.(image.id)} />)}
        </div>}
        {images.length > 0 && <small className="dd-image-hint">大图或多图会按需等比压缩</small>}
        {preparingImages && <small role="status">正在准备图片…</small>}
        <textarea ref={area} rows={1} value={draft}
          placeholder={caps.send ? '发消息…' : antigravity && showNativeRequests ? '请先处理上方请求' : '这个对话暂时只能阅读'}
          disabled={!caps.send} onChange={event => { setDraft(event.currentTarget.value); actions.draftChanged?.(event.currentTarget.value); }} />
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
              disabled={!caps.send || working || chat.uncertain || images.length >= maxImages}
              onClick={() => imageInput.current?.click()}><PlusIcon size={16} /></button>
          </>}
          {settings ? <>
            <Choice name="模型" label={settings.modelLabel} disabled={Boolean(modelDisabled || settings.models.length < 2)}
              onOpen={() => setPicker('model')} />
            <Choice name="推理强度" label={settings.effortLabel} disabled={Boolean(modelDisabled || settings.models.length < 2)}
              onOpen={() => setPicker('effort')} />
          </> : <>
            {nextModel ? <Choice name="下一轮模型" label={nextModel.label} disabled={Boolean(blocked)}
              onOpen={() => setPicker('next-model')} />
              : actions.openInitialModel && chat.model ? <Choice name="初始模型" label={chat.model}
              disabled={!connected || Boolean(working || chat.uncertain)} onOpen={actions.openInitialModel} />
              : chat.thread.agent === 'antigravity' && !intro ? <span className="dd-mini dd-observed-model"
                title={chat.model ?? '模型未知'}>
                <span>{chat.model ?? '模型未知'}</span>
              </span> : chat.model && <span className="dd-mini"><span>{chat.model}</span></span>}
            {chat.effort && <span className="dd-mini"><span>{chat.effort}</span></span>}
          </>}
          <span className="dd-spacer" />
          {chat.showUsage !== false && <ChatUsage usage={chat.contextUsage} provider={chat.thread.agent} invocation={chat.lastInvocation}
            accountQuota={chat.accountQuota} account={agents.find(agent => agent.id === chat.thread.agent)} />}
          {(!running && caps.send || running && (caps.stop || hasDraft && (caps.queue || caps.steer))) && <button type="button" className="dd-send" aria-label={running && !hasDraft ? stopLabel : running ? (caps.queue ? '排队发送' : chat.steerLabel ?? '立即引导') : '发送'}
            data-ready={hasDraft && !sendDisabled} data-stop={running && !hasDraft && caps.stop}
            disabled={Boolean(sendDisabled)}
            onClick={() => running && !hasDraft ? actions.stop() : void submit(running ? (caps.queue ? 'queue' : 'steer') : 'idle')}>
            {running && !hasDraft ? <StopIcon size={16} /> : <SendIcon size={18} />}
          </button>}
        </div>
      </div>
    </div>
    {picker && picker !== 'next-model' && settings && <ModelSheet settings={settings} focus={picker}
      onChanged={() => setChangedWhileRunning(running)} onClose={() => setPicker(undefined)} />}
    {picker === 'next-model' && nextModel && <ChoiceSheet title="下一轮模型" onClose={() => setPicker(undefined)}>
      <div className="dd-model-list">
        {nextModel.options.map(({ id, label }) => <button type="button" className="dd-model-option" key={id}
          aria-pressed={nextModel.selected === id} disabled={Boolean(blocked)} onClick={() => void selectNextModel(id)}>
          <strong>{label}</strong>{nextModel.selected === id && <span aria-hidden="true" className="dd-choice-tick">✓</span>}
        </button>)}
      </div>
    </ChoiceSheet>}
  </div>;
}
