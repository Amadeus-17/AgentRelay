import { Capacitor, registerPlugin } from '@capacitor/core';
import { useEffect, useRef, useState } from 'react';

const clipboard = registerPlugin<{ write(input: { text: string }): Promise<void> }>('RelayClipboard');

export async function copyText(text: string) {
  if (Capacitor.isPluginAvailable('RelayClipboard')) {
    await clipboard.write({ text });
    return;
  }
  if (navigator.clipboard?.writeText) {
    try { await navigator.clipboard.writeText(text); return; }
    catch { /* Try the selection fallback on older WebViews. */ }
  }
  const previous = document.activeElement;
  const field = document.createElement('textarea');
  field.readOnly = true;
  field.value = text;
  field.style.cssText = 'position:fixed;top:0;left:-9999px;opacity:0';
  document.body.appendChild(field);
  try {
    field.select();
    if (!document.execCommand('copy')) throw new Error('Copy unavailable');
  } finally {
    field.remove();
    if (previous instanceof HTMLElement) previous.focus({ preventScroll: true });
  }
}

type CopyState = 'idle' | 'copied' | 'failed';

export function CopyButton({ text, kind = 'reply' }: { text: string; kind?: 'reply' | 'code' | 'user' }) {
  const [state, setState] = useState<CopyState>('idle');
  const generation = useRef(0);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => {
    setState('idle');
    return () => {
      generation.current++;
      window.clearTimeout(timer.current);
    };
  }, [text]);

  async function copy() {
    const ticket = ++generation.current;
    window.clearTimeout(timer.current);
    const result = await copyText(text).then(() => 'copied' as const, () => 'failed' as const);
    if (ticket !== generation.current) return;
    setState(result);
    timer.current = window.setTimeout(() => setState('idle'), 1800);
  }

  const copied = state === 'copied';
  const failed = state === 'failed';
  const code = kind === 'code';
  const size = code ? 13 : 15;
  const noun = code ? '代码' : kind === 'user' ? '消息' : '回复';
  const label = failed ? '复制失败，请重试' : (copied ? '已复制' : '复制') + noun;
  return <button type="button" className={code ? 'dd-code-copy' : 'dd-reply-copy'}
    title={label} aria-label={label} aria-live="polite" data-copied={copied || undefined}
    data-failed={failed || undefined} onClick={() => void copy()}>
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={copied ? 2.2 : 1.8}
      strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {copied ? <path d="m5 12.5 4.2 4.2L19 7" /> : <>
        <rect x="9" y="9" width="11" height="11" rx="2.5" />
        <path d="M6 15H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v1" />
      </>}
    </svg>
    {failed ? <span>复制失败</span> : code ? <span>{copied ? '已复制' : '复制'}</span> : null}
  </button>;
}
