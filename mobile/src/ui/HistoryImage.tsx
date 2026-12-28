import { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import type { MarkdownLink } from '../../../gateway/src/client/components/MarkdownText';
import { gateway } from '../gateway';
import { documentPageLoader, historyFile, isInlineHistoryImage, type HistoryImageSource } from '../history-media';
import { ImageThumbnail, ImageViewer, useMediaDialog, useVisualViewportSize } from './ImageViewer';
import { PreviewComposer } from './PreviewComposer';
import './history-media.css';

type HistoryFile = NonNullable<ReturnType<typeof historyFile>>;
type LoadedFile =
  | { type: 'image'; url: string }
  | { type: 'text'; name: string; text: string; truncated: boolean }
  | { type: 'error' };

function useHistoryFile(origin: string, { path, type }: HistoryFile) {
  const [file, setFile] = useState<LoadedFile>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    setFile(undefined);
    const read = type === 'image'
      ? gateway.readHistoryImage({ gateway: origin, path }).then(({ url }) => {
        if (!isInlineHistoryImage(url)) throw new Error('Invalid image response');
        return { type: 'image' as const, url };
      })
      : gateway.readHistoryDocument({ gateway: origin, path }).then(value => ({
        type: 'text' as const, name: value.name, text: value.text, truncated: value.truncated,
      }));
    void read.then(value => { if (active) setFile(value); })
      .catch(() => { if (active) setFile({ type: 'error' }); });
    return () => { active = false; };
  }, [origin, path, type, attempt]);
  return { file, retry: () => setAttempt(value => value + 1) };
}

function ImageStatus({ failed, retry }: { failed: boolean; retry: () => void }) {
  return failed
    ? <button type="button" className="dd-history-media-status" onClick={retry}>图片暂不可用，重试</button>
    : <span className="dd-history-media-status" role="status">正在加载图片…</span>;
}

function ComputerImage({ origin, path, alt }: { origin: string; path: string; alt: string }) {
  const { file, retry } = useHistoryFile(origin, { path, type: 'image' });
  return file?.type === 'image' ? <ImageThumbnail key={file.url} src={file.url} alt={alt} /> : <ImageStatus failed={file?.type === 'error'} retry={retry} />;
}

export function HistoryImage({ origin, source, alt }: { origin?: string; source?: HistoryImageSource; alt: string }) {
  if (!source) return <span className="dd-history-media-status">{alt || '图片不可用'}</span>;
  if ('url' in source) return <ImageThumbnail key={source.url} src={source.url} alt={alt} />;
  return origin ? <ComputerImage key={origin + '\0' + source.path} origin={origin} path={source.path} alt={alt} /> :
    <span className="dd-history-media-status">图片暂不可用</span>;
}

function ImageFileViewer({ origin, target, title, onClose }: { origin: string; target: HistoryFile; title: string; onClose: () => void }) {
  const { file, retry } = useHistoryFile(origin, target);
  return <ImageViewer src={file?.type === 'image' ? file.url : undefined} title={title} onClose={onClose}
    fallback={<ImageStatus failed={file?.type === 'error'} retry={retry} />} />;
}

function DocumentViewer({ origin, target, title, onClose }: { origin: string; target: HistoryFile; title: string; onClose: () => void }) {
  const dialog = useMediaDialog(onClose);
  useVisualViewportSize(dialog);
  const { file, retry } = useHistoryFile(origin, target);
  return createPortal(<dialog ref={dialog} className="dd-history-file-viewer" aria-label="文件预览"
    onCancel={event => { event.preventDefault(); onClose(); }}
    onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
    <header><strong>{file?.type === 'text' ? file.name : title}</strong>
      <button type="button" aria-label="关闭文件预览" onClick={onClose}>×</button>
    </header>
    <div className="dd-history-file-stage">
      {file?.type === 'text' && <><pre>{file.text}</pre>{file.truncated && <p>仅显示文件开头，请在电脑上查看完整内容。</p>}</>}
      {file?.type === 'error' && <button type="button" className="dd-history-media-status" onClick={retry}>文件暂不可用，重试</button>}
      {!file && <span className="dd-history-media-status" role="status">正在读取文件…</span>}
    </div>
    <PreviewComposer />
  </dialog>, document.body);
}

type DocumentInfo = Awaited<ReturnType<typeof gateway.readHistoryDocumentPages>>;

function PagedDocumentViewer({ origin, target: { path }, title, onClose }: {
  origin: string; target: HistoryFile; title: string; onClose: () => void;
}) {
  const [attempt, setAttempt] = useState(0);
  const [info, setInfo] = useState<DocumentInfo>();
  const [page, setPage] = useState(1);
  const [src, setSrc] = useState<string>();
  const [error, setError] = useState('');
  const revision = info?.revision;
  const pages = useMemo(() => documentPageLoader(page => {
    const width = Math.min(1600, Math.max(960, Math.round(window.innerWidth * Math.min(window.devicePixelRatio || 2, 2.5))));
    return gateway.readHistoryDocumentPage({ gateway: origin, path, page, width, revision });
  }), [origin, path, revision]);
  useEffect(() => pages.clear, [pages]);

  useEffect(() => {
    let active = true;
    gateway.readHistoryDocumentPages({ gateway: origin, path }).then(value => {
      if (!active) return;
      setPage(current => Math.min(value.pageCount, current));
      setInfo(value);
    }).catch(reason => { if (active) setError(reason?.message || '文档预览失败。'); });
    return () => { active = false; };
  }, [origin, path, attempt]);

  useEffect(() => {
    if (!info) return;
    let active = true;
    pages.load(page).then(url => {
      if (!active) return;
      setSrc(url);
      if (page < info.pageCount) void pages.load(page + 1).catch(() => {});
    }).catch(reason => { if (active) setError(reason?.message || '文档页面加载失败。'); });
    return () => { active = false; };
  }, [info, page, pages]);

  function jump(next: number) {
    if (next === page) return;
    setError('');
    setSrc(undefined);
    setPage(next);
  }

  const footer = info && <nav className="dd-doc-pager" aria-label="文档翻页">
    <button type="button" disabled={page === 1} onClick={() => jump(page - 1)}>上一页</button>
    {info.pageCount > 1
      ? <select aria-label="跳转到指定页" value={page} onChange={event => jump(Number(event.target.value))}>
        {Array.from({ length: info.pageCount }, (_, i) =>
          <option key={i} value={i + 1}>第 {i + 1} / {info.pageCount} 页</option>)}
      </select>
      : <span>第 1 / 1 页</span>}
    <button type="button" disabled={page === info.pageCount} onClick={() => jump(page + 1)}>下一页</button>
  </nav>;
  return <ImageViewer src={src} title={info?.name || title} onClose={onClose} footer={footer}
    fallback={error ? <div className="dd-doc-error" role="alert">{error}
      <button type="button" onClick={() => {
        setError('');
        setInfo(undefined);
        setAttempt(value => value + 1);
      }}>重试</button>
    </div> : <span role="status">{info ? '正在加载文档页面…' : '正在电脑端生成文档预览…'}</span>} />;
}

function FileInfo({ href, title, onClose }: { href: string; title: string; onClose: () => void }) {
  const dialog = useMediaDialog(onClose);
  const [feedback, setFeedback] = useState('');
  useEffect(() => {
    if (!feedback) return;
    const timer = window.setTimeout(() => setFeedback(''), 1800);
    return () => window.clearTimeout(timer);
  }, [feedback]);
  let path = href;
  try {
    path = decodeURIComponent(href).replace(/^file:\/\/\/(?=[a-z]:\/)/i, '');
  } catch { /* Keep malformed escapes readable as supplied. */ }
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(path);
      setFeedback('已复制');
    } catch {
      setFeedback('复制失败，请长按路径复制');
    }
  };
  return createPortal(<dialog ref={dialog} className="dd-history-file-viewer" aria-label="文件信息"
    onCancel={event => { event.preventDefault(); onClose(); }}
    onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
    <header><strong>{title}</strong><button type="button" aria-label="关闭文件信息" onClick={onClose}>×</button></header>
    <div className="dd-file-info">
      <code>{path}</code>
      <p>此文件类型暂不支持在手机端预览，请在电脑上查看。</p>
      <button type="button" onClick={copy} aria-live="polite">{feedback || '复制路径'}</button>
    </div>
  </dialog>, document.body);
}

function webLink(href: string) {
  if (!/^https?:\/\/[^/\\\s]/i.test(href)) return false;
  try { return !!new URL(href).hostname; } catch { return false; }
}

export function HistoryFileLink({ origin, cwd, link }: { origin?: string; cwd?: string; link: MarkdownLink }) {
  const [open, setOpen] = useState(false);
  const target = link.href ? historyFile(link.href, cwd) : undefined;
  const href = link.href ?? '';
  if ((!origin || !target) && webLink(href)) {
    return <a href={href} target="_blank" rel="noopener noreferrer">{link.children}</a>;
  }
  const title = typeof link.children === 'string' ? link.children : target?.path.split('/').at(-1) || '文件';
  const FileViewer = target?.type === 'image' ? ImageFileViewer : target?.type === 'pages' ? PagedDocumentViewer : DocumentViewer;
  return <><button type="button" className="dd-history-file-link" onClick={() => setOpen(true)}>{link.children}</button>
    {open && (origin && target ? <FileViewer key={origin + '\0' + target.path} origin={origin} target={target} title={title} onClose={() => setOpen(false)} />
      : <FileInfo href={href} title={title} onClose={() => setOpen(false)} />)}
  </>;
}
