import { useEffect, useState } from 'react';
import { readDraftImage, type DraftImage } from '../codex-images';
import type { ProviderId } from '../conversation-ref';
import { CloseIcon } from './icons';
import { ImageThumbnail } from './ImageViewer';

export function DraftImagePreview({ image, origin, threadId, provider = 'codex', disabled, remove }: {
  image: DraftImage; origin: string; threadId: string; provider?: ProviderId; disabled: boolean; remove: () => void;
}) {
  const [source, setSource] = useState('');
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    let url = '';
    setSource('');
    setError('');
    void readDraftImage(origin, threadId, image, provider).then(blob => {
      if (active) { url = URL.createObjectURL(blob); setSource(url); }
    }).catch(() => { if (active) setError('图片读取失败，请移除后重选'); });
    return () => { active = false; if (url) URL.revokeObjectURL(url); };
  }, [origin, threadId, image, provider]);
  return <div className="dd-draft-image">
    {source && !error ? <ImageThumbnail key={source} src={source} alt={image.name} />
      : <span role="status" className="dd-image-placeholder">{error || '正在读取图片…'}</span>}
    <button type="button" className="dd-draft-image-remove" disabled={disabled} aria-label={'移除图片 ' + image.name} onClick={remove}><CloseIcon size={12} /></button>
  </div>;
}
