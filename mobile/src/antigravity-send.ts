import type { AntigravityControlSnapshot } from './gateway';

export function idleSendRoute(options: {
  nextModelId: string;
  observedModelId?: string | null;
  snapshot?: AntigravityControlSnapshot;
  setModel: boolean;
  canSendNative: boolean;
  canSendIdle: boolean;
}) {
  const { nextModelId, snapshot, setModel, canSendNative, canSendIdle } = options;
  if (nextModelId) {
    const selected = setModel && snapshot?.models.find(model => model.id === nextModelId);
    return selected ? { action: 'send_model', model: selected.id } as const : undefined;
  }
  // AgentAPI idle messages can appear as hidden system messages on desktop.
  if (setModel && snapshot?.runState === 'idle') {
    const model = snapshot.currentModel?.id ?? snapshot.models.find(m => m.id === options.observedModelId)?.id;
    if (model) return { action: 'send_model', model } as const;
  }
  if (canSendNative) return { action: 'native' } as const;
  if (canSendIdle) return { action: 'idle' } as const;
}
