import { elementScroll, observeElementOffset, useVirtualizer, type VirtualizerOptions } from '@tanstack/react-virtual';
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { CopyButton } from './CopyButton';
import { MarkdownText, type MarkdownLink } from './MarkdownText';
import { activityGroupSummary, liveReplyUpdates, historyRows, replyCopyKeys, replyPreview, typedReplyLength, typingInterval, type HistoryRow, type LiveReply } from './chat-history';
import { stamp } from './format';
import { thinkingGroupLabel } from './chat-history';
import { questionIntro } from '../codex-async-questions';
import { conversationKey, type ConversationRef } from '../conversation-ref';
import { markdownHistoryImage } from '../history-media';
import { readingPositions, type ReadingPosition } from '../reading-positions';
import { AgentGlyph, BrainIcon, ChevronDown, ChevronRight, FileIcon, SearchIcon, SparkIcon, TerminalIcon } from './icons';
import type { AgentId, ChatActions, ChatMessageModel } from './types';
import { HistoryFileLink, HistoryImage } from './HistoryImage';

type StepTone = 'terminal' | 'read' | 'edit' | 'search' | 'web' | 'plan' | 'spark';

function classifyStep(label?: string): StepTone {
  const text = label ?? '';
  if (/命令|终端|bash|shell|exec|run/i.test(text)) return 'terminal';
  if (/读取|查看|读文件|read|cat|view|inspect|打开/i.test(text)) return 'read';
  if (/修改|编辑|写入|创建|文件|patch|edit|write|apply|更新/i.test(text)) return 'edit';
  if (/搜索|查找|检索|grep|glob|find|search/i.test(text)) return 'search';
  if (/网页|网络|fetch|web|http|url/i.test(text)) return 'web';
  if (/计划|规划|任务|todo|plan/i.test(text)) return 'plan';
  return 'spark';
}

function StepBadge({ label }: { label?: string }) {
  const tone = classifyStep(label);
  let icon;
  if (tone === 'terminal') icon = <TerminalIcon size={12} />;
  else if (tone === 'search') icon = <SearchIcon size={12} />;
  else if (tone === 'read') {
    icon = <svg width={12} height={12} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M2.5 12s3.5-6 9.5-6 9.5 6 9.5 6-3.5 6-9.5 6-9.5-6-9.5-6z" /><circle cx="12" cy="12" r="2.8" />
    </svg>;
  } else if (tone === 'edit') {
    icon = <FileIcon size={12} />;
  } else if (tone === 'web') {
    icon = <svg width={12} height={12} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="8.5" /><path d="M3.5 12h17M12 3.5a13 13 0 0 1 0 17M12 3.5a13 13 0 0 0 0 17" />
    </svg>;
  } else if (tone === 'plan') {
    icon = <svg width={12} height={12} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M9 6h11M9 12h11M9 18h11M4 6l1.5 1.5L7.5 5M4 12l1.5 1.5L7.5 11M4 18l1.5 1.5L7.5 17" />
    </svg>;
  } else {
    icon = <SparkIcon size={12} />;
  }
  return <span className="dd-step-badge" data-tone={tone} aria-hidden="true">{icon}</span>;
}

function ActivityLead({ active }: { active: boolean }) {
  if (active) return <span className="dd-activity-lead dd-activity-lead-running" aria-hidden="true"><span className="dd-activity-dot" data-state="running" /></span>;
  return <span className="dd-activity-lead" aria-hidden="true">
    <svg width={13} height={13} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m5 12.5 4.2 4.2L19 7" />
    </svg>
  </span>;
}

type DetailsState = 'loading' | 'retry';
interface ActivityProps {
  message: ChatMessageModel;
  open: boolean;
  detail?: DetailsState;
  loadDetails?: ChatActions['loadDetails'];
  onToggle: (message: ChatMessageModel) => void;
  onRetry: (key: string) => void;
}

const Activity = memo(function Activity({ message, open, detail, loadDetails, onToggle, onRetry }: ActivityProps) {
  const thinking = message.kind === 'thinking';
  const text = message.detailText || message.text || message.commandPreview;
  const expandable = Boolean(text || (message.deferred && loadDetails));
  const label = message.streaming ? '正在思考…' : message.seconds !== undefined ? `已深度思考 ${message.seconds.toFixed(1)} 秒` : '思考摘要';
  const tip = open && message.deferred && loadDetails && (detail === 'retry'
    ? <button type="button" className="dd-detail-retry" onClick={() => onRetry(message.key)}>详情暂不可用，重试</button>
    : <span className="dd-detail-status" role="status">正在读取详情…</span>);
  const disclosure = expandable && (open ? <ChevronDown size={14} /> : <ChevronRight size={14} />);
  const toggle = { type: 'button' as const, 'aria-expanded': open, disabled: !expandable, onClick: () => onToggle(message) };
  if (thinking) return <>
    <button className="dd-think" {...toggle}><span className="dd-activity-lead" aria-hidden="true"><BrainIcon size={13} /></span><span>{label}</span>{disclosure}</button>
    {open && text && <div className="dd-think-body">{text}</div>}
    {tip}
  </>;
  return <div className="dd-steps">
    <button className="dd-step" {...toggle}>
      <StepBadge label={message.label} /><b>{message.label ?? '步骤'}</b>
      {(message.commandPreview || message.text) && <span>{message.commandPreview || message.text.split('\n', 1)[0]}</span>}{disclosure}
    </button>
    {open && text && <pre className="dd-step-detail">{text}</pre>}
    {tip}
  </div>;
});

const deliveryLabels = {
  sending: '发送中…', accepted: '电脑已接收', queued: '已排队',
  failed: '发送失败', uncertain: '结果未确认，请先核对',
};

const Prose = memo(function Prose({ message, revealed, origin, cwd, conversation }: {
  message: ChatMessageModel; revealed?: number; origin?: string; cwd?: string; conversation?: ConversationRef;
}) {
  const renderImage = useCallback((src: string | undefined, alt: string) =>
    <HistoryImage origin={origin} source={src ? markdownHistoryImage(src, cwd, conversation?.provider) : undefined} alt={alt} conversation={conversation} />, [origin, cwd, conversation?.provider, conversation?.conversationId]);
  const renderLink = useCallback((link: MarkdownLink) =>
    <HistoryFileLink origin={origin} cwd={cwd} link={link} conversation={conversation} />, [origin, cwd, conversation?.provider, conversation?.conversationId]);
  if (message.kind === 'system') return <div className="dd-system-message" title={message.text}>{message.text}</div>;
  if (message.kind === 'user') return <div className="dd-msg-user"><div>
    {message.images?.length ? <div className="dd-user-images">
      {message.images.map((source, index) => <HistoryImage key={index} origin={origin} source={source} conversation={conversation}
        alt={'已发送的图片 ' + (index + 1)} />)}
    </div> : null}
    {message.text}
    {message.delivery && <small className="dd-message-delivery" data-state={message.delivery} role="status">
      {message.delivery === 'failed' && <b aria-hidden="true">!</b>}
      {deliveryLabels[message.delivery]}
    </small>}
  </div></div>;
  if (message.questionHistory) {
    const { groupId, questions } = message.questionHistory;
    const prose = questionIntro(message.text, questions);
    const pending = questions.some(q => q.open);
    return <div className="dd-msg-agent dd-md">
      {prose && <MarkdownText text={prose} assistant renderImage={renderImage} renderLink={renderLink} />}
      <div className="dd-question-record">
        {questions.map((q, i) => <div key={i}>
          {(!prose || !prose.includes(q.title)) && <strong>{q.title}</strong>}
          {q.answer && <p>已回答 · {q.answer}</p>}
          {!q.open && !q.answer && <small>历史提问</small>}
        </div>)}
        {pending && <button type="button" className="dd-chip" onClick={() => {
          const card = document.getElementById('dd-question-' + groupId);
          card?.scrollIntoView({ block: 'nearest' });
          card?.querySelector<HTMLElement>('button:not(:disabled), textarea:not(:disabled)')?.focus({ preventScroll: true });
        }}>待回答 · 查看选项</button>}
      </div>
    </div>;
  }
  const typing = revealed !== undefined && revealed < message.text.length;
  return <div className="dd-msg-agent dd-md" data-streaming={typing || message.streaming || undefined}>
    {typing ? <p className="dd-reply-typing">{replyPreview(message.text, revealed)}</p> :
      <MarkdownText text={message.text} assistant renderImage={renderImage} renderLink={renderLink} />}
  </div>;
});

function estimate(row: HistoryRow | undefined): number {
  if (row?.kind !== 'message') return row?.kind === 'older' ? 50 : 38;
  if (row.message.kind === 'system') return 28;
  if (row.message.kind === 'activity' || row.message.kind === 'thinking') return 38;
  const lines = Math.max(row.message.text.split('\n').length, Math.ceil(row.message.text.length / 48));
  return 28 + lines * 23;
}

function bottomThreshold(scrollHeight: number, clientHeight: number): number {
  const overflow = scrollHeight - clientHeight;
  if (overflow <= 0) return 2;
  return Math.min(24, Math.max(2, Math.floor(overflow * 0.25)));
}

function ActivityGroup({ items, expanded, onToggle }: { items: ChatMessageModel[]; expanded: boolean; onToggle: () => void }) {
  const { title, preview } = activityGroupSummary(items);
  const running = title.startsWith('正在');
  return <button type="button" className="dd-activity-group" data-running={running || undefined} aria-expanded={expanded} onClick={onToggle}>
    <ActivityLead active={running} /><b>{title}</b>{preview && <span title={preview}>{preview}</span>}
    {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
  </button>;
}

function useReplyTyping(messages: ChatMessageModel[], ready: boolean) {
  const previous = useRef<ChatMessageModel[] | undefined>(undefined);
  const [revealed, setRevealed] = useState(new Map<string, number>());
  const active = useRef(new Map<string, { reply: LiveReply; started: number }>());
  const timer = useRef<number | undefined>(undefined);

  useLayoutEffect(() => {
    const before = previous.current;
    previous.current = messages;
    if (!ready || window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      if (timer.current !== undefined) {
        window.clearInterval(timer.current);
        timer.current = undefined;
        active.current.clear();
        setRevealed(new Map());
      }
      return;
    }
    if (!before) return;
    const updates = liveReplyUpdates(before, messages);
    const current = new Map(messages.map(m => [m.key, m]));
    let removed = false;
    for (const key of active.current.keys()) {
      if (!current.get(key)?.liveBody) { active.current.delete(key); removed = true; }
    }
    if (!updates.length && !removed) return;
    const started = performance.now();
    for (const reply of updates) {
      const existing = active.current.get(reply.key);
      if (existing) existing.reply.length = reply.length;
      else active.current.set(reply.key, { reply, started });
    }
    const update = () => {
      const next = new Map<string, number>();
      const now = performance.now();
      for (const [key, state] of active.current) {
        const length = typedReplyLength(state.reply, now - state.started);
        if (length >= state.reply.length) active.current.delete(key);
        else next.set(key, length);
      }
      if (active.current.size === 0) {
        window.clearInterval(timer.current);
        timer.current = undefined;
      }
      setRevealed(next);
    };
    if (timer.current === undefined && active.current.size) timer.current = window.setInterval(update, typingInterval);
    update();
  }, [messages, ready]);

  useEffect(() => {
    const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
    const change = () => {
      if (motion.matches && timer.current !== undefined) {
        window.clearInterval(timer.current);
        timer.current = undefined;
        active.current.clear();
        setRevealed(new Map());
      }
    };
    motion.addEventListener('change', change);
    return () => { motion.removeEventListener('change', change); window.clearInterval(timer.current); };
  }, []);
  return revealed;
}

interface HistoryProps {
  activeTurnId?: string;
  conversationRef?: ConversationRef;
  cwd?: string;
  messages: ChatMessageModel[];
  agent: AgentId;
  agentName: string;
  hasOlder: boolean;
  loadingOlder: boolean;
  loading: boolean;
  ready: boolean;
  loadOlder: ChatActions['loadOlder'];
  loadDetails?: ChatActions['loadDetails'];
  telemetry?: { text: string; onOpen: () => void };
}

export function ChatHistory(props: HistoryProps) {
  return <ChatHistoryPanel key={props.conversationRef ? conversationKey(props.conversationRef) : ''} {...props} />;
}

function ChatHistoryPanel({ conversationRef, cwd, messages, activeTurnId, agent, agentName, hasOlder, loadingOlder, loading, ready, loadOlder, loadDetails, telemetry }: HistoryProps) {
  const claude = agent === 'claude';
  const scroller = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const [followOnAppend, setFollowOnAppend] = useState(true);
  const initialPositioned = useRef(false);
  const lastOffset = useRef(0);
  const lastClientHeight = useRef(0);
  const [scope] = useState(conversationRef);
  const [savedPosition] = useState(() => scope && readingPositions.get(scope));
  const restore = useRef({ pages: 0, lastPage: '' });
  const interacted = useRef(false);
  const pendingPosition = useRef<ReadingPosition | null | undefined>(undefined);
  const saveTimer = useRef<number | undefined>(undefined);
  const savePosition = useCallback(() => {
    if (scope && pendingPosition.current !== undefined) {
      readingPositions.set(scope, pendingPosition.current);
      pendingPosition.current = undefined;
    }
  }, [scope]);
  const reveal = useReplyTyping(messages, ready);
  const [opened, setOpened] = useState(new Set<string>());
  const [openedGroups, setOpenedGroups] = useState(new Set<string>());
  const [details, setDetails] = useState(new Map<string, DetailsState>());
  const pending = useRef(new Set<string>());
  const previousGroups = useRef(new Map<string, string>());
  const previousThinkingGroups = useRef(new Map<string, string>());
  const rows = useMemo(() => historyRows(messages, hasOlder, openedGroups, previousGroups.current,
    previousThinkingGroups.current), [messages, hasOlder, openedGroups]);
  const copyKeys = useMemo(() => replyCopyKeys(messages, activeTurnId), [messages, activeTurnId]);
  const lastAssistantKey = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i]?.kind === 'assistant') return messages[i]!.key;
    }
    return undefined;
  }, [messages]);
  const getScrollElement = useCallback(() => scroller.current, []);
  const getItemKey = useCallback((index: number) => rows[index].key, [rows]);
  const estimateSize = useCallback((index: number) => {
    const row = rows[index];
    return estimate(row) + (row?.kind === 'message' && copyKeys.has(row.message.key) ? 44 : 0);
  }, [rows, copyKeys]);
  type ScrollOptions = VirtualizerOptions<HTMLDivElement, HTMLDivElement>;
  const observedTop = useRef<number | null>(null);
  const observeOffset = useCallback<ScrollOptions['observeElementOffset']>((instance, onChange) =>
    observeElementOffset(instance, (offset, scrolling) => {
      observedTop.current = offset;
      onChange(offset, scrolling);
    }), []);
  const writeOffset = useCallback<ScrollOptions['scrollToFn']>((offset, options, instance) => {
    const pane = instance.scrollElement;
    if (!pane) return;
    const previous = observedTop.current;
    // Row measurement and scroll-to-end reconciliation can run before a native
    // scroll event. Yield to that new position instead of applying an old correction.
    if (previous !== null && Math.abs(pane.scrollTop - Math.min(previous, pane.scrollHeight - pane.clientHeight)) > 1) return;
    elementScroll(offset, options, instance);
    observedTop.current = pane.scrollTop;
  }, []);

  const virtual = useVirtualizer({
    count: rows.length,
    getScrollElement,
    getItemKey,
    estimateSize,
    observeElementOffset: observeOffset,
    scrollToFn: writeOffset,
    overscan: 6,
    anchorTo: 'end',
    followOnAppend,
    scrollEndThreshold: 1,
    directDomUpdates: true,
    useFlushSync: false,
  });

  useLayoutEffect(() => {
    const groups = new Map<string, string>();
    const thinkingGroups = new Map<string, string>();
    for (const row of rows) {
      if (row.kind === 'activities') {
        for (const item of row.items) {
          groups.set(item.key, row.key);
          const old = previousThinkingGroups.current.get(item.key);
          if (old) thinkingGroups.set(item.key, old);
        }
      } else if (row.kind === 'thinkingGroup') {
        for (const item of row.items) thinkingGroups.set(item.key, row.key);
      }
    }
    previousGroups.current = groups;
    previousThinkingGroups.current = thinkingGroups;
  }, [rows]);

  useLayoutEffect(() => {
    if (!messages.length || initialPositioned.current || !ready) return;
    if (savedPosition) {
      const exact = rows.findIndex(row => row.key === savedPosition.rowKey);
      const index = exact >= 0 ? exact : rows.findIndex(row =>
        (row.kind === 'activities' || row.kind === 'thinkingGroup')
        && row.items.some(item => ('message:' + item.key) === savedPosition.rowKey));
      if (index >= 0) {
        const target = virtual.getOffsetForIndex(index, 'start');
        if (!target) return;
        initialPositioned.current = true;
        following.current = false;
        setFollowOnAppend(false);
        virtual.scrollToOffset(target[0] + (exact >= 0 ? savedPosition.inset : 0));
        return;
      }
      if (hasOlder && restore.current.pages < 6) {
        if (loadingOlder) return;
        const head = messages[0].key;
        if (restore.current.lastPage !== head) {
          restore.current.lastPage = head;
          restore.current.pages++;
          loadOlder();
          return;
        }
      }
    }
    initialPositioned.current = true;
    virtual.scrollToEnd();
  }, [hasOlder, loadOlder, loadingOlder, messages, ready, rows, savedPosition, virtual]);

  useEffect(() => {
    window.addEventListener('pagehide', savePosition);
    document.addEventListener('visibilitychange', savePosition);
    return () => {
      window.removeEventListener('pagehide', savePosition);
      document.removeEventListener('visibilitychange', savePosition);
      window.clearTimeout(saveTimer.current);
      savePosition();
    };
  }, [savePosition]);

  useLayoutEffect(() => {
    const root = scroller.current;
    if (!root) return;
    lastClientHeight.current = root.clientHeight;
    if (typeof ResizeObserver !== 'function') return;
    const observer = new ResizeObserver(() => {
      const height = root.clientHeight;
      const previousHeight = lastClientHeight.current;
      if (height === previousHeight) return;
      const offset = Math.max(0, root.scrollTop);
      // Use the pre-resize height to tell whether the reader was already at the bottom
      // before the container shrank (e.g., docked IME opening or multiline composer growth).
      const wasAtEnd = previousHeight > 0 &&
        root.scrollHeight - previousHeight - offset <= bottomThreshold(root.scrollHeight, previousHeight);
      lastClientHeight.current = height;
      if (initialPositioned.current && following.current && wasAtEnd && height < previousHeight) {
        observedTop.current = root.scrollTop;
        virtual.scrollToEnd();
        const maxTop = Math.max(0, root.scrollHeight - height);
        if (maxTop > root.scrollTop) {
          root.scrollTop = maxTop;
          observedTop.current = root.scrollTop;
        }
      }
    });
    observer.observe(root);
    return () => observer.disconnect();
  }, [virtual]);

  const requestDetails = useCallback((key: string) => {
    if (!loadDetails || pending.current.has(key)) return;
    pending.current.add(key);
    const show = (state: DetailsState) => setDetails(previous => new Map(previous).set(key, state));
    show('loading');
    void Promise.resolve().then(() => loadDetails(key)).then(() => setDetails(previous => { const next = new Map(previous); next.delete(key); return next; }), () => show('retry')).finally(() => {
      pending.current.delete(key);
    });
  }, [loadDetails]);

  const openedRef = useRef(opened);
  openedRef.current = opened;
  const toggle = useCallback((message: ChatMessageModel) => {
    if (!openedRef.current.has(message.key) && message.deferred) requestDetails(message.key);
    setOpened(previous => {
      const next = new Set(previous);
      if (next.has(message.key)) next.delete(message.key); else next.add(message.key);
      return next;
    });
  }, [requestDetails]);

  const toggleGroup = (key: string) => setOpenedGroups(previous => {
    const next = new Set(previous);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    return next;
  });

  const userReading = () => {
    interacted.current = true;
    if (savedPosition && !initialPositioned.current) initialPositioned.current = true;
  };
  const goToLatest = (keepKeyboard = false) => {
    const pane = scroller.current;
    if (!pane) return;
    interacted.current = true;
    initialPositioned.current = true;
    following.current = true;
    setFollowOnAppend(true);
    window.clearTimeout(saveTimer.current);
    pendingPosition.current = null;
    savePosition();
    observedTop.current = pane.scrollTop;
    virtual.scrollToEnd();
    if (!keepKeyboard) pane.focus({ preventScroll: true });
  };
  // Only the tap that sent a new message may leave an older reading position.
  // Late acknowledgements and background activity must not take keyboard focus.
  const latest = messages.at(-1);
  const lastSent = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    if (latest?.delivery !== 'sending' || lastSent.current === latest.key) return;
    lastSent.current = latest.key;
    goToLatest(true);
  }, [latest?.delivery, latest?.key]);
  const history = <div className="dd-chat-scroll" ref={scroller} tabIndex={claude ? -1 : undefined}
    onWheel={userReading} onPointerDown={userReading} onKeyDown={userReading} onScroll={event => {
    const el = event.currentTarget;
    const offset = Math.max(0, el.scrollTop);
    const height = el.clientHeight;
    const previousHeight = lastClientHeight.current;
    if (previousHeight > 0 && height !== previousHeight) {
      const wasAtEnd = el.scrollHeight - previousHeight - offset <= bottomThreshold(el.scrollHeight, previousHeight);
      lastClientHeight.current = height;
      if (initialPositioned.current && following.current && wasAtEnd && height < previousHeight) {
        observedTop.current = el.scrollTop;
        virtual.scrollToEnd();
        const maxTop = Math.max(0, el.scrollHeight - height);
        if (maxTop > el.scrollTop) {
          el.scrollTop = maxTop;
          observedTop.current = el.scrollTop;
        }
        return;
      }
    }
    const follow = el.scrollHeight - height - offset <= bottomThreshold(el.scrollHeight, height);
    if (follow !== following.current) { following.current = follow; setFollowOnAppend(follow); }
    if (offset < 60 && offset < lastOffset.current && hasOlder && !loadingOlder) loadOlder();
    lastOffset.current = offset;
    if (!scope || !interacted.current) return;
    if (following.current) pendingPosition.current = null;
    else {
      const anchor = virtual.getVirtualItems().find(item => item.end > offset &&
        ['message', 'activities', 'thinkingGroup'].includes(rows[item.index]?.kind));
      if (!anchor) return;
      pendingPosition.current = { rowKey: rows[anchor.index].key, inset: offset - anchor.start };
    }
    window.clearTimeout(saveTimer.current);
    saveTimer.current = window.setTimeout(savePosition, 120);
  }}>
    {!!rows.length && <div className="dd-history-list" ref={virtual.containerRef}>
      {virtual.getVirtualItems().map(item => {
        const row = rows[item.index];
        const settled = row.kind === 'message' && row.message.kind === 'assistant'
          && !row.message.streaming && !reveal.has(row.message.key);
        const showCopy = settled && copyKeys.has(row.message.key);
        const showUsage = settled && telemetry && row.message.key === lastAssistantKey;
        return <div className="dd-history-row" key={row.key} data-index={item.index} ref={virtual.measureElement}>
          {row.kind === 'older' ? <div className="dd-older">
            <button type="button" disabled={loadingOlder} onClick={loadOlder}>{loadingOlder ? '正在加载…' : '加载更早的消息'}</button>
          </div> : row.kind === 'stamp' ? <div className="dd-sep">{stamp(row.at)}</div>
            : row.kind === 'author' ? <div className="dd-msg-who" data-provider={agent}>
              <span className="dd-agent-logo"><AgentGlyph agent={agent} size={10.5} /></span>{agentName.toUpperCase()}
            </div> : row.kind === 'activities' ? <ActivityGroup items={row.items} expanded={openedGroups.has(row.key)} onToggle={() => toggleGroup(row.key)} />
            : row.kind === 'thinkingGroup' ? <div className="dd-activity-entry">
              <button type="button" className="dd-think" aria-expanded={openedGroups.has(row.key)} onClick={() => toggleGroup(row.key)}>
                <span className="dd-activity-lead" aria-hidden="true"><BrainIcon size={13} /></span><span>{thinkingGroupLabel(row.items)}</span>
                {openedGroups.has(row.key) ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
              </button>
            </div>
            : row.message.kind === 'activity' || row.message.kind === 'thinking'
              ? <div className="dd-activity-entry"><Activity message={row.message} open={opened.has(row.message.key)} detail={details.get(row.message.key)}
                onToggle={toggle} onRetry={requestDetails} loadDetails={loadDetails} /></div>
              : <>
                <Prose message={row.message} revealed={reveal.get(row.message.key)} origin={conversationRef?.gateway} cwd={cwd} conversation={conversationRef} />
                {(showCopy || showUsage) && <div className="dd-reply-actions">
                  {showCopy && <CopyButton text={row.message.text} />}
                  {showUsage && <div className="dd-turn-telemetry">
                    <button type="button" className="dd-turn-telemetry-btn" onClick={telemetry.onOpen}>
                      <span>{telemetry.text}</span>
                      <ChevronRight size={12} />
                    </button>
                  </div>}
                </div>}
              </>}
        </div>;
      })}
    </div>}
    {!messages.length && <div className="dd-empty dd-chat-empty" role="status" data-loading={loading || undefined}>
      {loading ? <div className="dd-chat-loading-pill">
        <span className="dd-chat-loading-spinner" aria-hidden="true" />
        <span>正在读取对话…</span>
      </div> : <>
        <span className="dd-agent-logo dd-chat-empty-glyph" data-provider={agent} aria-hidden="true">
          <AgentGlyph agent={agent} size={24} />
        </span>
        <strong className="dd-chat-empty-title">{agentName}</strong>
        <p className="dd-chat-empty-caption">这个对话还没有消息</p>
      </>}
    </div>}
  </div>;
  if (!claude) return history;
  return <div className="dd-claude-history">
    {history}
    {!!messages.length && !followOnAppend && <button type="button" className="dd-history-latest" onClick={() => goToLatest()}>
      <span>回到最新</span><ChevronDown aria-hidden="true" size={15} />
    </button>}
  </div>;
}
