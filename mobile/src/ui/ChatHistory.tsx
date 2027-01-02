import { elementScroll, observeElementOffset, useVirtualizer, type VirtualizerOptions } from '@tanstack/react-virtual';
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { MarkdownText, type MarkdownLink } from './MarkdownText';
import { activityGroupSummary, liveReplyUpdates, historyRows, replyPreview, typedReplyLength, typingInterval, type HistoryRow, type LiveReply } from './chat-history';
import { stamp } from './format';
import { moveAnchor, nearHistoryStart, prependPosition, thinkingGroupLabel } from './chat-history';
import { questionIntro } from '../codex-async-questions';
import { conversationKey, type ConversationRef } from '../conversation-ref';
import { markdownHistoryImage } from '../history-media';
import type { ReadingPosition } from '../reading-positions';
import { AgentGlyph, BrainIcon, ChevronDown, ChevronRight, FileIcon, SelectTextIcon, SparkIcon, TerminalIcon } from './icons';
import type { AgentId, ChatActions, ChatMessageModel } from './types';
import { CopyButton, copyText } from './CopyButton';
import { HistoryFileLink, HistoryImage } from './HistoryImage';
import { readContainedSelection } from './TextSelectSheet';

function stepIcon(label?: string) {
  if (/命令|终端/.test(label ?? '')) return <TerminalIcon size={14} />;
  if (/文件|修改/.test(label ?? '')) return <FileIcon size={14} />;
  return <SparkIcon size={14} />;
}

type DetailsState = 'loading' | 'retry';
interface ActivityProps {
  message: ChatMessageModel;
  open: boolean;
  detail?: DetailsState;
  loadDetails?: ChatActions['loadDetails'];
  onToggle: (message: ChatMessageModel) => void;
  onRetry: (key: string) => void;
  onSelectText?: (text: string) => void;
}

const Activity = memo(function Activity({ message, open, detail, loadDetails, onToggle, onRetry, onSelectText }: ActivityProps) {
  const thinking = message.kind === 'thinking';
  const text = message.detailText || message.text || message.commandPreview;
  const expandable = Boolean(text || (message.deferred && loadDetails));
  const label = message.streaming ? '正在思考…' : message.seconds !== undefined ? `已深度思考 ${message.seconds.toFixed(1)} 秒` : '思考摘要';
  const tip = open && message.deferred && loadDetails && (detail === 'retry'
    ? <button type="button" className="dd-detail-retry" onClick={() => onRetry(message.key)}>详情暂不可用，重试</button>
    : <span className="dd-detail-status" role="status">正在读取详情…</span>);
  const disclosure = expandable && (open ? <ChevronDown size={14} /> : <ChevronRight size={14} />);
  const toggle = { type: 'button' as const, 'aria-expanded': open, disabled: !expandable, onClick: () => onToggle(message) };
  const detailActions = open && text && text.trim().length > 0 && <div className="dd-detail-actions">
    <CopyButton text={text} kind="user" />
    {onSelectText && <button type="button" className="dd-reply-copy" aria-label="自由选字" title="自由选字"
      onClick={() => onSelectText(text)}><SelectTextIcon size={15} /><span>选字</span></button>}
  </div>;
  if (thinking) return <>
    <button className="dd-think" {...toggle}><BrainIcon size={14} /><span>{label}</span>{disclosure}</button>
    {open && text && <div className="dd-think-body">{text}</div>}
    {detailActions}
    {tip}
  </>;
  return <div className="dd-steps">
    <button className="dd-step" {...toggle}>
      {stepIcon(message.label)}<b>{message.label ?? '步骤'}</b>
      {(message.commandPreview || message.text) && <span>{message.commandPreview || message.text.split('\n', 1)[0]}</span>}{disclosure}
    </button>
    {open && text && <pre className="dd-step-detail">{text}</pre>}
    {detailActions}
    {tip}
  </div>;
});

const deliveryLabels = {
  sending: '发送中…', accepted: '电脑已接收', queued: '已排队',
  failed: '发送失败', uncertain: '结果未确认，请先核对',
};

function bottomThreshold(scrollHeight: number, clientHeight: number): number {
  const scrollable = Math.max(0, scrollHeight - clientHeight);
  return Math.max(2, Math.min(24, Math.round(Math.min(clientHeight * 0.03, scrollable))));
}

const Prose = memo(function Prose({ message, revealed, origin, cwd, onSelectText }: {
  message: ChatMessageModel; revealed?: number; origin?: string; cwd?: string; onSelectText?: (text: string) => void;
}) {
  const renderImage = useCallback((src: string | undefined, alt: string) =>
    <HistoryImage origin={origin} source={src ? markdownHistoryImage(src, cwd) : undefined} alt={alt} />, [origin, cwd]);
  const renderLink = useCallback((link: MarkdownLink) =>
    <HistoryFileLink origin={origin} cwd={cwd} link={link} />, [origin, cwd]);
  if (message.kind === 'system') return <div className="dd-system-message" title={message.text}>{message.text}</div>;
  if (message.kind === 'user') return <>
    <div className="dd-msg-user"><div>
      {message.images?.length ? <div className="dd-user-images">
        {message.images.map((source, index) => <HistoryImage key={index} origin={origin} source={source}
          alt={'已发送的图片 ' + (index + 1)} />)}
      </div> : null}
      {message.text}
      {message.delivery && <small className="dd-message-delivery" data-state={message.delivery} role="status">
        {message.delivery === 'failed' && <b aria-hidden="true">!</b>}
        {deliveryLabels[message.delivery]}
      </small>}
    </div></div>
    {message.text.trim().length > 0 && <div className="dd-user-actions">
      <CopyButton text={message.text} kind="user" />
      {onSelectText && <button type="button" className="dd-reply-copy" aria-label="自由选字" title="自由选字"
        onClick={() => onSelectText(message.text)}><SelectTextIcon size={15} /><span>选字</span></button>}
    </div>}
  </>;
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
  const showCopy = !typing && !message.streaming && message.text.trim().length > 0;
  return <div className="dd-msg-agent dd-md" data-streaming={typing || message.streaming || undefined}>
    {typing ? <p className="dd-reply-typing">{replyPreview(message.text, revealed)}</p> :
      <MarkdownText text={message.text} assistant renderImage={renderImage} renderLink={renderLink} />}
    {showCopy && <div className="dd-reply-actions">
      <CopyButton text={message.text} />
      {onSelectText && <button type="button" className="dd-reply-copy" aria-label="自由选字" title="自由选字"
        onClick={() => onSelectText(message.text)}><SelectTextIcon size={15} /><span>选字</span></button>}
    </div>}
  </div>;
});

function estimate(row: HistoryRow | undefined): number {
  if (row?.kind !== 'message') return row?.kind === 'older' ? 44 : 38;
  if (row.message.kind === 'system') return 28;
  if (row.message.kind === 'activity' || row.message.kind === 'thinking') return 38;
  const lines = Math.max(row.message.text.split('\n').length, Math.ceil(row.message.text.length / 48));
  return 28 + lines * 26;
}

function ActivityGroup({ items, expanded, onToggle }: { items: ChatMessageModel[]; expanded: boolean; onToggle: () => void }) {
  const { title, preview } = activityGroupSummary(items);
  return <button type="button" className="dd-activity-group" aria-expanded={expanded} onClick={onToggle}>
    {stepIcon(title)}<b>{title}</b>{preview && <span title={preview}>{preview}</span>}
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
  onSelectText?: (text: string) => void;
  onInsertDraft?: (text: string) => void;
}

export function ChatHistory(props: HistoryProps) {
  return <ChatHistoryPanel key={props.conversationRef ? conversationKey(props.conversationRef) : ''} {...props} />;
}

function ChatHistoryPanel({ conversationRef, cwd, messages, agent, agentName, hasOlder, loadingOlder, loading, ready, loadOlder, loadDetails, onSelectText, onInsertDraft }: HistoryProps) {
  const scroller = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const [followOnAppend, setFollowOnAppend] = useState(true);
  const setFollowing = useCallback((next: boolean) => {
    if (following.current === next) return;
    following.current = next;
    setFollowOnAppend(next);
  }, []);
  const initialPositioned = useRef(false);
  const lastOffset = useRef(0);
  const interacted = useRef(false);
  const reveal = useReplyTyping(messages, ready);
  const [opened, setOpened] = useState(new Set<string>());
  const [openedGroups, setOpenedGroups] = useState(new Set<string>());
  const [details, setDetails] = useState(new Map<string, DetailsState>());
  const pending = useRef(new Set<string>());
  const previousGroups = useRef(new Map<string, string>());
  const previousThinkingGroups = useRef(new Map<string, string>());
  const rows = useMemo(() => historyRows(messages, hasOlder, openedGroups, previousGroups.current,
    previousThinkingGroups.current), [messages, hasOlder, openedGroups]);
  const previousRows = useRef(rows);
  type VisibleAnchor = ReadingPosition & { viewportTop?: number };
  const visibleAnchor = useRef<VisibleAnchor | undefined>(undefined);
  const prependAnchor = useRef<(VisibleAnchor & { until: number }) | undefined>(undefined);
  const getScrollElement = useCallback(() => scroller.current, []);
  const getItemKey = useCallback((index: number) => rows[index].key, [rows]);
  const estimateSize = useCallback((index: number) => estimate(rows[index]), [rows]);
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
    if (options.adjustments) {
      if (prependAnchor.current) moveAnchor(prependAnchor.current, pane.scrollTop - lastOffset.current);
      pane.scrollTop += options.adjustments;
      observedTop.current = lastOffset.current = pane.scrollTop;
      return;
    }
    const previous = observedTop.current;
    // Scroll-to-end reconciliation can run before a native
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

  // This version exposes the measurement policy on the instance.
  virtual.shouldAdjustScrollPositionOnItemSizeChange = (item, _delta, instance) =>
    item.start < (instance.scrollOffset ?? 0) && !following.current;

  const rowTop = (el: HTMLDivElement, key: string) => {
    const row = el.querySelector<HTMLElement>('[data-row-key="' + CSS.escape(key) + '"]');
    if (row) return row.getBoundingClientRect().top - el.getBoundingClientRect().top;
  };

  const captureAnchor = (offset: number) => {
    const item = virtual.getVirtualItems().find(item => item.end > offset &&
      ['message', 'activities', 'thinkingGroup'].includes(rows[item.index]?.kind));
    if (!item) return;
    const rowKey = rows[item.index].key;
    const anchor: VisibleAnchor = { rowKey, inset: offset - item.start };
    const top = scroller.current && rowTop(scroller.current, rowKey);
    if (top != null) anchor.viewportTop = top;
    visibleAnchor.current = anchor;
  };

  useLayoutEffect(() => {
    const before = previousRows.current;
    previousRows.current = rows;
    const el = scroller.current;
    if (!el || !initialPositioned.current || following.current) {
      prependAnchor.current = undefined;
      return;
    }
    const position = prependPosition(before, rows, visibleAnchor.current);
    if (position) prependAnchor.current = { ...position, until: performance.now() + 600 };
    const anchor = prependAnchor.current;
    if (!anchor) return;
    const index = rows.findIndex(row => row.key === anchor.rowKey);
    let frame = 0;
    const stabilize = (initial = false) => {
      if (prependAnchor.current !== anchor) return;
      if (index < 0 || following.current || performance.now() >= anchor.until) {
        prependAnchor.current = undefined;
        captureAnchor(el.scrollTop);
        return;
      }
      if (!initial) moveAnchor(anchor, el.scrollTop - lastOffset.current);
      const top = rowTop(el, anchor.rowKey);
      if (top !== undefined && anchor.viewportTop !== undefined) {
        const drift = top - anchor.viewportTop;
        if (Math.abs(drift) >= 0.5) el.scrollTop += drift;
      } else {
        const target = virtual.getOffsetForIndex(index, 'start');
        if (target) {
          const nextTop = Math.max(0, target[0] + anchor.inset);
          observedTop.current = lastOffset.current = nextTop;
          virtual.scrollToOffset(nextTop);
          el.scrollTop = nextTop;
        }
      }
      observedTop.current = lastOffset.current = el.scrollTop;
      frame = requestAnimationFrame(() => stabilize());
    };
    stabilize(!!position);
    return () => cancelAnimationFrame(frame);
  }, [rows, virtual]);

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

  const lastMessage = messages.at(-1);
  const lastKey = lastMessage?.key;
  const lastDelivery = lastMessage?.delivery;
  const lastSentKey = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    const isNewSend = Boolean(lastKey?.startsWith('optimistic:')) || (lastDelivery === 'sending' && lastSentKey.current !== lastKey);
    if (!isNewSend) return;
    lastSentKey.current = lastKey;
    initialPositioned.current = true;
    setFollowing(true);
    virtual.scrollToEnd();
  }, [lastKey, lastDelivery, setFollowing, virtual]);

  const pinToEnd = useCallback((el: HTMLDivElement) => {
    setFollowing(true);
    virtual.scrollToEnd();
    el.scrollTop = el.scrollHeight;
    observedTop.current = lastOffset.current = el.scrollTop;
  }, [setFollowing, virtual]);

  const totalSize = virtual.getTotalSize();
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el || !messages.length || !ready) return;
    initialPositioned.current = true;
    if (!interacted.current) pinToEnd(el);
  }, [messages.length, ready, rows, totalSize, pinToEnd]);

  const hasRows = rows.length > 0;
  useLayoutEffect(() => {
    const root = scroller.current;
    if (!root || typeof ResizeObserver !== 'function') return;
    let previousHeight = root.clientHeight;
    const observer = new ResizeObserver(() => {
      const height = root.clientHeight;
      const oldHeight = previousHeight;
      previousHeight = height;
      if (!initialPositioned.current) return;
      if (!interacted.current) {
        pinToEnd(root);
      } else if (height !== oldHeight && following.current && root.scrollHeight - oldHeight - root.scrollTop <= bottomThreshold(root.scrollHeight, oldHeight)) {
        virtual.scrollToEnd();
      }
    });
    observer.observe(root);
    // Direct DOM updates can resize the list without a React render.
    if (hasRows && root.firstElementChild) observer.observe(root.firstElementChild);
    return () => observer.disconnect();
  }, [hasRows, pinToEnd, virtual]);

  const requestDetails = useCallback((key: string) => {
    if (!loadDetails || pending.current.has(key)) return;
    pending.current.add(key);
    const show = (state: DetailsState) => setDetails(previous => new Map(previous).set(key, state));
    show('loading');
    void Promise.resolve().then(() => loadDetails(key)).then(
      () => setDetails(previous => {
        if (!previous.has(key)) return previous;
        const next = new Map(previous);
        next.delete(key);
        return next;
      }),
      () => show('retry'),
    ).finally(() => {
      pending.current.delete(key);
    });
  }, [loadDetails]);

  const toggle = useCallback((message: ChatMessageModel) => {
    const next = new Set(opened);
    if (next.has(message.key)) next.delete(message.key);
    else {
      next.add(message.key);
      if (message.deferred) requestDetails(message.key);
    }
    setOpened(next);
  }, [opened, requestDetails]);

  const toggleGroup = (key: string) => setOpenedGroups(previous => {
    const next = new Set(previous);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    return next;
  });

  const [nativeSelection, setNativeSelection] = useState('');
  const [selectionCopied, setSelectionCopied] = useState(false);
  const selectionTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(selectionTimer.current), []);
  useEffect(() => {
    const sync = () => {
      if (document.querySelector('dialog[open]')) { setNativeSelection(''); return; }
      setNativeSelection(readContainedSelection(scroller.current));
    };
    document.addEventListener('selectionchange', sync);
    return () => document.removeEventListener('selectionchange', sync);
  }, []);

  const copyNativeSelection = () => {
    const text = readContainedSelection(scroller.current) || nativeSelection;
    if (!text) return;
    window.clearTimeout(selectionTimer.current);
    void copyText(text).then(() => {
      window.getSelection()?.removeAllRanges();
      setNativeSelection('');
      setSelectionCopied(true);
      selectionTimer.current = window.setTimeout(() => setSelectionCopied(false), 1500);
    }, () => {});
  };

  const userReading = () => {
    interacted.current = true;
  };
  return <div className="dd-chat-scroll" ref={scroller}
    onTouchStart={userReading} onWheel={userReading} onPointerDown={userReading} onKeyDown={userReading} onScroll={event => {
    const el = event.currentTarget;
    const offset = Math.max(0, el.scrollTop);
    if (!interacted.current) {
      setFollowing(true);
      lastOffset.current = offset;
      return;
    }
    setFollowing(el.scrollHeight - el.clientHeight - offset <= bottomThreshold(el.scrollHeight, el.clientHeight));
    if (prependAnchor.current) moveAnchor(prependAnchor.current, offset - lastOffset.current);
    else captureAnchor(offset);
    if (initialPositioned.current && !following.current && !prependAnchor.current && hasOlder && !loadingOlder &&
      offset <= lastOffset.current && nearHistoryStart(offset, el.clientHeight)) loadOlder();
    lastOffset.current = offset;
  }}>
    {!!rows.length && <div className="dd-history-list" ref={virtual.containerRef}>
      {virtual.getVirtualItems().map(item => {
        const row = rows[item.index];
        return <div className="dd-history-row" key={row.key} data-row-key={row.key} data-index={item.index} ref={virtual.measureElement}>
          {row.kind === 'older' ? <div className="dd-older">
            <button type="button" disabled={loadingOlder} onClick={() => {
              if (scroller.current) captureAnchor(scroller.current.scrollTop);
              loadOlder();
            }}>{loadingOlder ? '正在加载…' : '加载更早的消息'}</button>
          </div> : row.kind === 'stamp' ? <div className="dd-sep">{stamp(row.at)}</div>
            : row.kind === 'author' ? <div className="dd-msg-who">
              <span className="dd-agent-logo"><AgentGlyph agent={agent} size={14} /></span>{agentName.toUpperCase()}
            </div> : row.kind === 'activities' ? <ActivityGroup items={row.items} expanded={openedGroups.has(row.key)} onToggle={() => toggleGroup(row.key)} />
            : row.kind === 'thinkingGroup' ? <div className="dd-activity-entry">
              <button type="button" className="dd-think" aria-expanded={openedGroups.has(row.key)} onClick={() => toggleGroup(row.key)}>
                <BrainIcon size={14} /><span>{thinkingGroupLabel(row.items)}</span>
                {openedGroups.has(row.key) ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
              </button>
            </div>
            : row.message.kind === 'activity' || row.message.kind === 'thinking'
              ? <div className="dd-activity-entry"><Activity message={row.message} open={opened.has(row.message.key)} detail={details.get(row.message.key)}
                onToggle={toggle} onRetry={requestDetails} loadDetails={loadDetails} onSelectText={onSelectText} /></div>
              : <Prose message={row.message} revealed={reveal.get(row.message.key)} origin={conversationRef?.gateway} cwd={cwd} onSelectText={onSelectText} />}
        </div>;
      })}
    </div>}
    {!messages.length && <div className="dd-empty" role="status">{loading ? '正在读取对话…' : '这个对话还没有消息'}</div>}
    {(nativeSelection || selectionCopied) && <div className="dd-selection-bar" role="region" aria-label="已选文本操作">
      {selectionCopied && !nativeSelection
        ? <span className="dd-selection-done" role="status">已复制选中内容</span>
        : <>
          <button type="button" className="dd-selection-btn" data-tone="primary"
            onMouseDown={event => event.preventDefault()} onClick={copyNativeSelection}>
            复制已选（{nativeSelection.length} 字）
          </button>
          {onInsertDraft && <button type="button" className="dd-selection-btn"
            onMouseDown={event => event.preventDefault()} onClick={() => {
              const snippet = readContainedSelection(scroller.current) || nativeSelection;
              if (!snippet) return;
              window.getSelection()?.removeAllRanges();
              setNativeSelection('');
              onInsertDraft(snippet);
            }}>填入输入框</button>}
        </>}
    </div>}
  </div>;
}
