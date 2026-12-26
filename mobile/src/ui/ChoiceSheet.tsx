import { useEffect, useRef, type ReactNode } from 'react';
import { CloseIcon } from './icons';

export function ChoiceSheet({ title, onClose, children }: {
  title: string; onClose: () => void; children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const touchStart = useRef<number | null>(null);
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (!dialog.open) dialog.showModal();
    return () => { if (dialog.open) dialog.close(); };
  }, []);
  useEffect(() => {
    const back = (event: Event) => {
      (event as CustomEvent<{ handled: boolean }>).detail.handled = true;
      event.stopImmediatePropagation();
      onClose();
    };
    window.addEventListener('dd-back', back, true);
    window.addEventListener('agentrelay-close-media', onClose);
    return () => { window.removeEventListener('dd-back', back, true); window.removeEventListener('agentrelay-close-media', onClose); };
  }, [onClose]);

  return <dialog ref={ref} className="dd-card dd-choice-sheet dd-sheet" aria-label={title}
    onCancel={event => { event.preventDefault(); onClose(); }} onClick={event => {
      if (event.target !== event.currentTarget) return;
      const { top, left, right } = event.currentTarget.getBoundingClientRect();
      if (event.clientY < top || event.clientX < left || event.clientX > right) onClose();
    }}>
    <header className="dd-choice-head dd-sheet-head"
      onTouchStart={event => { touchStart.current = event.touches[0]?.clientY ?? null; }}
      onTouchEnd={event => {
        if (touchStart.current !== null && event.changedTouches[0].clientY - touchStart.current > 55) onClose();
        touchStart.current = null;
      }}>
      <div className="dd-sheet-handle" aria-hidden="true" />
      <h2>{title}</h2>
      <button className="dd-icon-btn dd-sheet-close" type="button" aria-label="关闭选择面板" onClick={onClose}><CloseIcon size={16} /></button>
    </header>
    <div className="dd-sheet-body">{children}</div>
  </dialog>;
}
