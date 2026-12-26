import type { ReactNode } from 'react';
import { ChevronLeft } from './icons';

export function PageBar({ title, onBack, backLabel = '返回工作台', actions }: {
  title: string; onBack: () => void; backLabel?: string; actions?: ReactNode;
}) {
  return <header className="dd-page-bar">
    <button type="button" className="dd-icon-btn dd-page-bar-back" aria-label={backLabel} onClick={onBack}><ChevronLeft size={19} /></button>
    <h1>{title}</h1>
    {actions && <div className="dd-page-bar-actions">{actions}</div>}
  </header>;
}
