import { useLayoutEffect, useRef } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { MarkdownText } from '../../gateway/src/client/components/MarkdownText';
import { ApprovalDock } from '../../gateway/src/client/components/ApprovalDock';
import type { CodexThread } from './codex-threads';
import type { CodexChannel } from './codex-channel';
import { useCodexConversation } from './codex-conversation';

export function CodexHistory({ thread, connected, channel, writable, origin }: {
  thread: CodexThread; connected: boolean; channel: CodexChannel; writable: boolean; origin?: string;
}) {
  const scroll = useRef<HTMLDivElement>(null);
  const restore = useRef<{ key: string; offset: number } | 'latest' | null>(null);
  const history = useCodexConversation(thread, channel, connected, {
    writable, origin,
    beforeMessagesChange(change) {
      const pane = scroll.current;
      if (!pane) return;
      if (change === 'initial') {
        restore.current = 'latest';
      } else if (change === 'prepend') {
        const top = pane.getBoundingClientRect().top;
        const node = [...pane.querySelectorAll<HTMLElement>('[data-message-key]')]
          .find(element => element.getBoundingClientRect().bottom > top);
        if (node?.dataset.messageKey) {
          restore.current = { key: node.dataset.messageKey, offset: node.getBoundingClientRect().top - top };
        }
      } else if (pane.scrollHeight - pane.scrollTop - pane.clientHeight < 96 && !restore.current) {
        restore.current = 'latest';
      }
    },
  });
  const { messages, loading, loaded, error, turnId: turn, draft, uncertain, working, requests, actionError } = history;
  const virtual = useVirtualizer({
    count: messages.length,
    getScrollElement: () => scroll.current,
    getItemKey: index => messages[index]!.key,
    estimateSize: index => messages[index]?.kind === 'activity' ? 36 : 116,
    overscan: 9,
  });

  useLayoutEffect(() => {
    const pane = scroll.current;
    const anchor = restore.current;
    restore.current = null;
    if (!pane || !anchor) return;
    if (anchor === 'latest') {
      pane.scrollTop = pane.scrollHeight;
      return;
    }
    const node = [...pane.querySelectorAll<HTMLElement>('[data-message-key]')].find(el => el.dataset.messageKey === anchor.key);
    if (node) {
      pane.scrollTop += node.getBoundingClientRect().top - pane.getBoundingClientRect().top - anchor.offset;
      return;
    }
    const index = messages.findIndex(message => message.key === anchor.key);
    if (index < 0) return;
    const offset = virtual.getOffsetForIndex(index, 'start')?.[0];
    if (offset !== undefined) virtual.scrollToOffset(offset - anchor.offset);
    const frame = requestAnimationFrame(() => {
      const current = [...pane.querySelectorAll<HTMLElement>('[data-message-key]')].find(el => el.dataset.messageKey === anchor.key);
      if (current) pane.scrollTop += current.getBoundingClientRect().top - pane.getBoundingClientRect().top - anchor.offset;
    });
    return () => cancelAnimationFrame(frame);
  }, [messages, virtual]);

  return <section className="card history-panel">
    <div className="thread-heading"><h2>对话记录</h2>{turn && <span className="status" data-state="connected">运行中</span>}</div>
    {error && <p className="notice" role="status">{error}</p>}
    {!connected && <p className="thread-feedback" role="status">等待网关重新连接。</p>}
    {history.hasOlder && <button className="control history-more" type="button" disabled={!connected || loading}
      onClick={() => void history.loadOlder()}>{loading ? '正在加载…' : '加载更早的消息'}</button>}
    <div ref={scroll} className="history-scroll" style={messages.length ? undefined : { height: 'auto' }}>
      {loading && !loaded && <p className="thread-feedback" role="status">正在读取原对话记录…</p>}
      {loaded && !messages.length && <p className="thread-feedback">这一页没有可显示的消息。</p>}
      <div className="history-window" style={{ height: virtual.getTotalSize() }}>
        {virtual.getVirtualItems().map(row => {
          const message = messages[row.index]!;
          return <div key={message.key} ref={virtual.measureElement} className="history-row" data-index={row.index}
            data-message-key={message.key} style={{ transform: 'translateY(' + row.start + 'px)' }}>
            {message.kind === 'activity' ? <details className="history-activity">
              <summary>{message.label}</summary>{message.text && <MarkdownText text={message.text} />}
            </details>
              : <article className="history-message" data-kind={message.kind}>
                <h3>{message.label}</h3><MarkdownText text={message.text} assistant={message.kind === 'assistant'} />
              </article>}
          </div>;
        })}
      </div>
    </div>
    {error && !loaded && connected && <button className="control" type="button" onClick={() => void history.refresh()}>重试</button>}
    {writable && connected && <ApprovalDock requests={requests} onRespond={(request, decision) => history.answer(request.requestId, decision)}
      onError={history.reportActionError} />}
    {writable && <form className="chat-composer" onSubmit={event => { event.preventDefault(); void history.send(draft, 'idle'); }}>
      <label htmlFor="chat-draft">发给 Codex</label>
      <textarea id="chat-draft" value={draft} maxLength={8000} disabled={working}
        onChange={event => history.setDraft(event.currentTarget.value)} />
      <div className="row">
        {turn ? <>
          <button className="control" type="button" disabled={!connected || !loaded || working || uncertain || !draft.trim()}
            onClick={() => void history.send(draft, 'queue')}>排队</button>
          <button className="control" type="button" disabled={!connected || !loaded || working || uncertain || !draft.trim()}
            onClick={() => void history.send(draft, 'steer')}>立即引导</button>
          <button className="danger" type="button" disabled={!connected || !loaded || working || uncertain}
            onClick={() => void history.stop()}>停止</button>
        </> : <button className="control" disabled={!connected || !loaded || working || uncertain || !draft.trim()} type="submit">发送</button>}
        {uncertain && <button className="control" type="button" onClick={() => history.acknowledgeDraft(false)}>已核对原对话</button>}
      </div>
      {actionError && <p className="notice" role="status">{actionError}</p>}
    </form>}
  </section>;
}
