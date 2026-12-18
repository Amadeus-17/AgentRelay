import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import type { MarkdownLink } from '../../../gateway/src/client/components/MarkdownText';
import { PreviewLink } from '../../../gateway/src/client/components/PreviewLinks';
import { gateway } from '../gateway';
import type { ConversationRef } from '../conversation-ref';
import { historyFile, isLocalHistoryLink, isInlineHistoryImage, type HistoryImageSource } from '../history-media';
import { ImageThumbnail, ImageViewer, useMediaDialog } from './ImageViewer';
import { acquireHistoryFile } from '../history-file-cache';
import './history-media.css';

type HistoryFile = NonNullable<ReturnType<typeof historyFile>>;
type LoadedFile =
  | { type: 'image'; url: string }
  | { type: 'text'; name: string; text: string; truncated: boolean }
  | { type: 'error'; message?: string };

function useHistoryFile(origin: string, { path, type }: HistoryFile, conversation?: ConversationRef) {
  const [file, setFile] = useState<LoadedFile>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    setFile(undefined);
    const cache = acquireHistoryFile(JSON.stringify([origin, conversation?.provider, conversation?.conversationId, path, type]), () => conversation?.provider === 'claude'
      ? gateway.getClaudeFile({ gateway: origin, conversationId: conversation.conversationId, path }).then(value => {
        if (value.provider !== 'claude' || value.conversationId !== conversation.conversationId) throw new Error('会话身份不匹配。');
        if (type === 'image') {
          if (value.kind !== 'image' || !value.url || !isInlineHistoryImage(value.url)) throw new Error('图片格式无效。');
          return { type: 'image' as const, url: value.url };
        }
        if (!['text', 'markdown'].includes(value.kind) || typeof value.text !== 'string') throw new Error('不是可预览的文本文件。');
        return { type: 'text' as const, name: value.name, text: value.text, truncated: value.truncated };
      })
      : type === 'image'
      ? gateway.readHistoryImage({ gateway: origin, path }).then(({ url }) => {
        if (!isInlineHistoryImage(url)) throw new Error('Invalid image response');
        return { type: 'image' as const, url };
      })
      : gateway.readHistoryDocument({ gateway: origin, path }).then(value => ({
        type: 'text' as const, name: value.name, text: value.text, truncated: value.truncated,
      })));
    void cache.promise.then(value => { if (active) setFile(value); })
      .catch(error => { if (active) setFile({ type: 'error', message: conversation?.provider === 'claude' ? error?.message : undefined }); });
    return () => { active = false; cache.release(); };
  }, [origin, path, type, attempt, conversation?.provider, conversation?.conversationId]);
  return { file, retry: () => setAttempt(value => value + 1) };
}

function ImageStatus({ failed, retry }: { failed: boolean; retry: () => void }) {
  return failed
    ? <button type="button" className="dd-history-media-status" onClick={retry}>图片暂不可用，重试</button>
    : <span className="dd-history-media-status" role="status">正在加载图片…</span>;
}

function ComputerImage({ origin, path, alt, conversation }: { origin: string; path: string; alt: string; conversation?: ConversationRef }) {
  const { file, retry } = useHistoryFile(origin, { path, type: 'image' }, conversation);
  return file?.type === 'image' ? <ImageThumbnail key={file.url} src={file.url} alt={alt} /> : <ImageStatus failed={file?.type === 'error'} retry={retry} />;
}

export function HistoryImage({ origin, source, alt, conversation }: { origin?: string; source?: HistoryImageSource; alt: string; conversation?: ConversationRef }) {
  if (!source) return <span className="dd-history-media-status">{alt || '图片不可用'}</span>;
  if ('url' in source) return isInlineHistoryImage(source.url) && source.url.length <= 1_500_000
    ? <ImageThumbnail key={source.url} src={source.url} alt={alt} />
    : <span className="dd-history-media-status">外部或过大的图片未自动加载，请在电脑查看。</span>;
  return origin ? <ComputerImage key={origin + '\0' + source.path} origin={origin} path={source.path} alt={alt} conversation={conversation} /> :
    <span className="dd-history-media-status">图片暂不可用</span>;
}

function ImageFileViewer({ origin, target, title, onClose, conversation }: { origin: string; target: HistoryFile; title: string; onClose: () => void; conversation?: ConversationRef }) {
  const { file, retry } = useHistoryFile(origin, target, conversation);
  return <ImageViewer src={file?.type === 'image' ? file.url : undefined} title={title} onClose={onClose}
    fallback={<ImageStatus failed={file?.type === 'error'} retry={retry} />} />;
}

function DocumentViewer({ origin, target, title, onClose, conversation }: { origin: string; target: HistoryFile; title: string; onClose: () => void; conversation?: ConversationRef }) {
  const dialog = useMediaDialog(onClose);
  const { file, retry } = useHistoryFile(origin, target, conversation);
  return createPortal(<dialog ref={dialog} className="dd-history-file-viewer" aria-label="文件预览"
    onCancel={event => { event.preventDefault(); onClose(); }}
    onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
    <header><strong>{file?.type === 'text' ? file.name : title}</strong>
      <button type="button" aria-label="关闭文件预览" onClick={onClose}>×</button>
    </header>
    <div className="dd-history-file-stage">
      {file?.type === 'text' && <><pre>{file.text}</pre>{file.truncated && <p>仅显示文件开头，请在电脑上查看完整内容。</p>}</>}
      {file?.type === 'error' && file.message && <p>{file.message}</p>}
      {file?.type === 'error' && <button type="button" className="dd-history-media-status" onClick={retry}>文件暂不可用，重试</button>}
      {!file && <span className="dd-history-media-status" role="status">正在读取文件…</span>}
    </div>
  </dialog>, document.body);
}

export function HistoryFileLink({ origin, cwd, link, conversation }: { origin?: string; cwd?: string; link: MarkdownLink; conversation?: ConversationRef }) {
  const [open, setOpen] = useState(false);
  const target = link.href && historyFile(link.href, cwd, conversation?.provider);
  if (link.href && !target && isLocalHistoryLink(link.href, cwd)) {
    return <span title="此类型暂不支持手机预览，请在电脑查看">{link.children}（在电脑查看）</span>;
  }
  if (!origin || !target) return <PreviewLink {...link} />;
  const title = typeof link.children === 'string' ? link.children : target.path.split('/').at(-1) || '文件';
  const FileViewer = target.type === 'image' ? ImageFileViewer : DocumentViewer;
  return <><button type="button" className="dd-history-file-link" onClick={() => setOpen(true)}>{link.children}</button>
    {open && <FileViewer key={origin + '\0' + target.path} origin={origin} target={target} title={title} conversation={conversation} onClose={() => setOpen(false)} />}
  </>;
}
