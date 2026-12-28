import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { SendIcon } from './icons';

export interface PreviewComposerValue {
  draft: string;
  onDraftChange: (text: string) => void;
  onVoiceEdited: (text: string) => void;
  onSend: () => Promise<boolean> | boolean;
  canCompose: boolean;
  sendDisabled: boolean;
  primaryLabel: string;
  placeholder: string;
  running: boolean;
  error?: string;
  notice?: string;
  voiceBar?: ReactNode;
  voiceMic?: ReactNode;
}

const PreviewComposerContext = createContext<PreviewComposerValue | null>(null);

export const PreviewComposerProvider = PreviewComposerContext.Provider;

export function useHasPreviewComposer(): boolean {
  return useContext(PreviewComposerContext) !== null;
}

export function PreviewComposer() {
  const ctx = useContext(PreviewComposerContext);
  const area = useRef<HTMLTextAreaElement>(null);
  const [sentNotice, setSentNotice] = useState('');

  useLayoutEffect(() => {
    const el = area.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = Math.min(112, el.scrollHeight) + 'px';
  }, [ctx?.draft]);

  useEffect(() => {
    if (!sentNotice) return;
    const timer = window.setTimeout(() => setSentNotice(''), 2200);
    return () => window.clearTimeout(timer);
  }, [sentNotice]);

  if (!ctx) return null;

  const triggerSend = async () => {
    if (ctx.sendDisabled) return;
    setSentNotice('');
    try {
      const ok = await ctx.onSend();
      if (ok) setSentNotice(ctx.running ? '已提交到当前对话' : '已发送到当前对话');
    } catch { /* Error is surfaced via ctx.error. */ }
  };

  return <div className="dd-preview-composer" onClick={event => event.stopPropagation()}>
    {ctx.error && <p className="dd-preview-composer-status" data-tone="error" role="alert">{ctx.error}</p>}
    {!ctx.error && sentNotice && <p className="dd-preview-composer-status" data-tone="ok" role="status">{sentNotice}</p>}
    {!ctx.error && !sentNotice && ctx.notice && <p className="dd-preview-composer-status" role="status">{ctx.notice}</p>}
    {ctx.voiceBar}
    <div className="dd-preview-composer-row">
      <textarea
        ref={area}
        rows={1}
        value={ctx.draft}
        disabled={!ctx.canCompose}
        aria-label="对照文件输入消息"
        placeholder={ctx.canCompose ? (ctx.running ? ctx.placeholder : '对照当前文件输入修改指令…') : ctx.placeholder}
        onCompositionStart={event => ctx.onVoiceEdited(event.currentTarget.value)}
        onChange={event => {
          if (sentNotice) setSentNotice('');
          ctx.onVoiceEdited(event.currentTarget.value);
          ctx.onDraftChange(event.currentTarget.value);
        }}
        onKeyDown={event => {
          if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
            event.preventDefault();
            void triggerSend();
          }
        }}
      />
      {ctx.voiceMic}
      <button
        type="button"
        className="dd-send dd-preview-send"
        aria-label={ctx.primaryLabel}
        data-ready={!ctx.sendDisabled}
        disabled={ctx.sendDisabled}
        onClick={() => void triggerSend()}
      >
        <SendIcon size={17} />
      </button>
    </div>
  </div>;
}
