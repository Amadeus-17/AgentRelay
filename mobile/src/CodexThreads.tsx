import { useEffect, useRef, useState } from 'react';
import { type CodexThread, useCodexThreads } from './codex-threads';

const statusLabel = {
  active: '运行中', idle: '空闲', notLoaded: '未加载', systemError: '异常', unknown: '未知',
};

function ThreadRows({ rows, onOpen }: { rows: CodexThread[]; onOpen?: (thread: CodexThread) => void }) {
  return <ul className="thread-list">{rows.map(thread => {
    const content = <>
      <span className="thread-title">{thread.name}</span>
      <span className="thread-meta">
        <span className="thread-state" data-state={thread.status}>{thread.awaitingInput ? '等待输入' : statusLabel[thread.status]}</span>
        {thread.updatedAt > 0 && <time dateTime={new Date(thread.updatedAt * 1000).toISOString()}>
          {new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
            .format(thread.updatedAt * 1000)}
        </time>}
      </span>
    </>;
    return <li key={thread.id}>{onOpen
      ? <button type="button" className="thread-row" onClick={() => onOpen(thread)}>{content}</button>
      : <div className="thread-row">{content}</div>}</li>;
  })}</ul>;
}

export function CodexThreads({ connected, onOpen }: { connected: boolean; onOpen?: (thread: CodexThread) => void }) {
  const list = useCodexThreads(connected);
  const [drawer, setDrawer] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const pane = dialog.current;
    if (drawer && pane && !pane.open) pane.showModal();
    else if (!drawer && pane?.open) pane.close();
  }, [drawer]);

  const feedback = !connected ? '等待网关重新连接。'
    : list.error || (!list.loaded ? '正在读取 Codex…' : list.rows.length ? '' : '暂无 Codex 对话。');

  const openThread = onOpen ? (thread: CodexThread) => {
    setDrawer(false);
    onOpen(thread);
  } : undefined;

  return <section className="card thread-card">
    <div className="thread-heading">
      <h2>最近对话</h2>
      <button className="control" type="button" onClick={() => setDrawer(true)}>全部对话</button>
    </div>
    {feedback && <p className="thread-feedback" role="status">{feedback}</p>}
    {list.rows.length > 0 && <ThreadRows rows={list.rows.slice(0, 8)} onOpen={openThread} />}
    {connected && list.error && <button className="control" disabled={list.loading} onClick={() => void list.refresh()}>重试</button>}
    <dialog ref={dialog} className="thread-drawer" onClose={() => setDrawer(false)} aria-labelledby="drawer-title">
      <div className="thread-heading">
        <h2 id="drawer-title">Codex 对话</h2>
        <button className="control" type="button" onClick={() => setDrawer(false)}>关闭</button>
      </div>
      {feedback && <p className="thread-feedback" role="status">{feedback}</p>}
      {connected && <button className="control" type="button" disabled={list.loading}
        onClick={() => void list.refresh()}>刷新列表</button>}
      {list.rows.length > 0 && <ThreadRows rows={list.rows} onOpen={openThread} />}
      {list.more && <button className="control" disabled={!connected || list.loading}
        onClick={() => void list.loadMore()}>{list.loading ? '正在加载…' : '加载更早的对话'}</button>}
    </dialog>
  </section>;
}
