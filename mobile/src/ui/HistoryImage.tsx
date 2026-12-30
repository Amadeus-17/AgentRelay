import { useCallback, useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import type { MarkdownLink } from '../../../gateway/src/client/components/MarkdownText';
import { gateway } from '../gateway';
import { computerLink } from '../computer-link';
import { documentPageLoader, downloadableFile, historyFile, isInlineHistoryImage, type HistoryImageSource } from '../history-media';
import { DownloadIcon } from './icons';
import { ImageThumbnail, ImageViewer, useMediaDialog, useVisualViewportSize } from './ImageViewer';
import { PreviewComposer } from './PreviewComposer';
import './history-media.css';

function useFileDownload(origin?: string, filePath?: string) {
  const [downloading, setDownloading] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(''), 4000);
    return () => window.clearTimeout(timer);
  }, [notice]);
  const download = useCallback(() => {
    if (!origin || !filePath || downloading) return;
    setDownloading(true);
    setNotice('');
    setError('');
    void gateway.downloadHistoryFile({ gateway: origin, path: filePath }).then(saved => {
      setNotice(`已保存至 ${saved.location}`);
    }).catch(err => {
      setError(err instanceof Error ? err.message : '下载失败，请检查网络后重试。');
    }).finally(() => setDownloading(false));
  }, [origin, filePath, downloading]);
  return {
    onDownload: origin && filePath ? download : undefined,
    downloading,
    downloadNotice: notice || undefined,
    downloadError: error || undefined,
  };
}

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
  const dl = useFileDownload(origin, path);
  return file?.type === 'image' ? <ImageThumbnail key={file.url} src={file.url} alt={alt} {...dl} />
    : <ImageStatus failed={file?.type === 'error'} retry={retry} />;
}

export function HistoryImage({ origin, source, alt }: { origin?: string; source?: HistoryImageSource; alt: string }) {
  if (!source) return <span className="dd-history-media-status">{alt || '图片不可用'}</span>;
  if ('url' in source) return <ImageThumbnail key={source.url} src={source.url} alt={alt} />;
  return origin ? <ComputerImage key={origin + '\0' + source.path} origin={origin} path={source.path} alt={alt} /> :
    <span className="dd-history-media-status">图片暂不可用</span>;
}

function ImageFileViewer({ origin, target, title, onClose }: { origin: string; target: HistoryFile; title: string; onClose: () => void }) {
  const { file, retry } = useHistoryFile(origin, target);
  const dl = useFileDownload(origin, target.path);
  return <ImageViewer src={file?.type === 'image' ? file.url : undefined} title={title} onClose={onClose} {...dl}
    fallback={<ImageStatus failed={file?.type === 'error'} retry={retry} />} />;
}

function DocumentViewer({ origin, target, title, onClose }: { origin: string; target: HistoryFile; title: string; onClose: () => void }) {
  const dialog = useMediaDialog(onClose);
  useVisualViewportSize(dialog);
  const { file, retry } = useHistoryFile(origin, target);
  const dl = useFileDownload(origin, target.path);
  return createPortal(<dialog ref={dialog} className="dd-history-file-viewer" aria-label="文件预览"
    onCancel={event => { event.preventDefault(); onClose(); }}
    onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
    <header><strong>{file?.type === 'text' ? file.name : title}</strong>
      {dl.onDownload && <button type="button" aria-label={dl.downloading ? '正在下载原文件' : '下载原文件到手机'}
        title="下载原文件到手机" disabled={dl.downloading} onClick={dl.onDownload}><DownloadIcon size={18} /></button>}
      <button type="button" aria-label="关闭文件预览" onClick={onClose}>×</button>
    </header>
    {(dl.downloading || dl.downloadNotice || dl.downloadError) && (
      <div className="dd-download-inline" data-tone={dl.downloadError ? 'error' : dl.downloadNotice ? 'ok' : undefined} role="status">
        {dl.downloadError || dl.downloadNotice || '正在从电脑下载原文件…'}
      </div>
    )}
    <div className="dd-history-file-stage">
      {file?.type === 'text' && <><pre>{file.text}</pre>{file.truncated && <p>仅显示文件开头，可点右上角下载按钮获取完整原文件。</p>}</>}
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
  const dl = useFileDownload(origin, path);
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
  return <ImageViewer src={src} title={info?.name || title} onClose={onClose} footer={footer} {...dl}
    fallback={error ? <div className="dd-doc-error" role="alert">{error}
      <button type="button" onClick={() => {
        setError('');
        setInfo(undefined);
        setAttempt(value => value + 1);
      }}>重试</button>
    </div> : <span role="status">{info ? '正在加载文档页面…' : '正在电脑端生成文档预览…'}</span>} />;
}

function FileInfo({ origin, downloadPath, href, title, onClose }: {
  origin?: string; downloadPath?: string; href: string; title: string; onClose: () => void;
}) {
  const dialog = useMediaDialog(onClose);
  const [feedback, setFeedback] = useState('');
  const dl = useFileDownload(origin, downloadPath);
  useEffect(() => {
    if (!feedback) return;
    const timer = window.setTimeout(() => setFeedback(''), 1800);
    return () => window.clearTimeout(timer);
  }, [feedback]);
  let path = downloadPath ?? href;
  try {
    path = decodeURIComponent(path).replace(/^file:\/\/\/(?=[a-z]:\/)/i, '');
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
      <p>{dl.onDownload ? '此文件暂不支持直接预览，但可直接下载到手机查看。' : '此文件类型暂不支持在手机端预览，请在电脑上查看。'}</p>
      {(dl.downloadNotice || dl.downloadError) && (
        <p className="dd-file-info-status" data-tone={dl.downloadError ? 'error' : 'ok'} role="status">
          {dl.downloadError || dl.downloadNotice}
        </p>
      )}
      <div className="dd-file-info-actions">
        {dl.onDownload && <button type="button" disabled={dl.downloading} onClick={dl.onDownload}>
          {dl.downloading ? '正在下载…' : '下载到手机'}
        </button>}
        <button type="button" className={dl.onDownload ? 'dd-file-info-secondary' : undefined} onClick={copy} aria-live="polite">
          {feedback || '复制路径'}
        </button>
      </div>
    </div>
  </dialog>, document.body);
}

function webLink(href: string) {
  if (!/^https?:\/\/[^/\\\s]/i.test(href)) return false;
  try { return !!new URL(href).hostname; } catch { return false; }
}

function ComputerPageLink({ origin, target, link }: {
  origin?: string; target: NonNullable<ReturnType<typeof computerLink>>; link: MarkdownLink;
}) {
  const [failed, setFailed] = useState(false);
  if (!target.url) return <span>{link.children}（仅支持端口 1024 至 65535 的电脑本机网页）</span>;
  if (!origin) return <span>{link.children}（请连接电脑）</span>;
  return <><button type="button" className="dd-history-file-link" data-file-kind="web"
    title={'在电脑上读取网页 · 端口 ' + target.port} onClick={() => {
      setFailed(false);
      void gateway.openComputerPage({ gateway: origin, url: target.url }).catch(() => setFailed(true));
    }}>
    <span className="dd-file-badge" data-kind="web" aria-hidden="true">网页</span><span>{link.children}</span>
  </button>{failed && <span className="dd-history-media-status" role="alert">未能打开电脑网页，请检查配对连接后重试。</span>}</>;
}

export function HistoryFileLink({ origin, cwd, link }: { origin?: string; cwd?: string; link: MarkdownLink }) {
  const [open, setOpen] = useState(false);
  const page = link.href ? computerLink(link.href) : undefined;
  if (page) return <ComputerPageLink key={(origin ?? '') + '\0' + (page.url ?? '')} origin={origin} target={page} link={link} />;
  const target = link.href ? historyFile(link.href, cwd) : undefined;
  const downloadable = !target && origin && link.href ? downloadableFile(link.href, cwd) : undefined;
  const href = link.href ?? '';
  if ((!origin || (!target && !downloadable)) && webLink(href)) {
    return <a href={href} target="_blank" rel="noopener noreferrer">{link.children}</a>;
  }
  const title = typeof link.children === 'string' ? link.children : (target?.path ?? downloadable?.path)?.split('/').at(-1) || '文件';
  const FileViewer = target?.type === 'image' ? ImageFileViewer : target?.type === 'pages' ? PagedDocumentViewer : DocumentViewer;
  return <><button type="button" className="dd-history-file-link" onClick={() => setOpen(true)}>{link.children}</button>
    {open && (origin && target ? <FileViewer key={origin + '\0' + target.path} origin={origin} target={target} title={title} onClose={() => setOpen(false)} />
      : <FileInfo origin={origin} downloadPath={downloadable?.path} href={href} title={title} onClose={() => setOpen(false)} />)}
  </>;
}
