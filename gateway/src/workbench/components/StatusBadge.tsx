import React from 'react';
import {
  Activity,
  AlertTriangle,
  Check,
  CheckCircle2,
  CircleDashed,
  Clock,
  HelpCircle,
  Layers,
  OctagonX,
  ShieldAlert,
  WifiOff,
  XCircle
} from 'lucide-react';
import { getStateDisplayMeta } from '../state';
import type { WorkbenchTaskState } from '../types';

interface StatusBadgeProps {
  state: WorkbenchTaskState | string;
  stateLabel?: string;
  compact?: boolean;
}

const ICON_MAP = {
  approval: ShieldAlert,
  question: HelpCircle,
  running: Activity,
  background: Layers,
  queued: Clock,
  accepted: Check,
  completed: CheckCircle2,
  failed: XCircle,
  interrupted: OctagonX,
  stale: AlertTriangle,
  idle: CircleDashed,
  offline: WifiOff
} as const;

export const StatusBadge: React.FC<StatusBadgeProps> = ({ state, stateLabel, compact = false }) => {
  const meta = getStateDisplayMeta(state, stateLabel);
  const Icon = ICON_MAP[meta.iconName];

  return (
    <span
      className={`wb-status-badge wb-tone-${meta.tone}${compact ? ' wb-status-compact' : ''}`}
      data-state={state}
      title={meta.label}
    >
      <Icon size={compact ? 12 : 13} strokeWidth={2.2} aria-hidden="true" className="wb-status-icon" />
      <span className="wb-status-text">{meta.label}</span>
    </span>
  );
};
