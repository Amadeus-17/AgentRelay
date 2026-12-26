import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import type { MarkdownLink } from '../../../gateway/src/client/components/MarkdownText';
import { PreviewLink } from '../../../gateway/src/client/components/PreviewLinks';
import { gateway } from '../gateway';
import { historyFile, isInlineHistoryImage, type HistoryImageSource } from '../history-media';
import { ImageThumbnail, ImageViewer, useMediaDialog } from './ImageViewer';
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
  </dialog>, document.body);
}

export function HistoryFileLink({ origin, cwd, link }: { origin?: string; cwd?: string; link: MarkdownLink }) {
  const [open, setOpen] = useState(false);
  const target = link.href && historyFile(link.href, cwd);
  if (!origin || !target) return <PreviewLink {...link} />;
  const title = typeof link.children === 'string' ? link.children : target.path.split('/').at(-1) || '文件';
  const FileViewer = target.type === 'image' ? ImageFileViewer : DocumentViewer;
  return <><button type="button" className="dd-history-file-link" onClick={() => setOpen(true)}>{link.children}</button>
    {open && <FileViewer key={origin + '\0' + target.path} origin={origin} target={target} title={title} onClose={() => setOpen(false)} />}
  </>;
}
