import { CLAUDE_FOLLOW, type ClaudeModel, type ClaudeConversation } from '../../gateway/src/shared/claude';

const familyName: Record<string, string> = { opus: 'Opus', sonnet: 'Sonnet', haiku: 'Haiku', fable: 'Fable' };
const family = /^(?:(?:anthropic[./])?claude[-_\s]+)?(opus|sonnet|haiku|fable)(?=$|[-_.\s])(?:[-_\s]+(\d{1,2})(?!\d)(?:[-_.](\d{1,2})(?!\d))?)?/i;

/** Format only the caption. The selected CLI identifier is never reconstructed from the label. */
export function claudeModelLabel(id: string | undefined, label: string, options: readonly ClaudeModel[] = []): string {
  if (!id) {
    if (label === '保持会话当前模型') return '当前';
    if (label === 'CLI 默认模型' || label === '会话默认模型') return '默认';
  }
  const resolved = options.find(option => option.id === id)?.resolvedModel;
  for (const name of [resolved, label, id]) {
    if (!name) continue;
    const found = family.exec(name.trim());
    if (found?.[2]) return familyName[found[1].toLowerCase()] + ' ' + [found[2], found[3]].filter(Boolean).join('.') +
      (id?.toLowerCase().endsWith('[1m]') ? ' 1M' : '');
  }
  return label || id || '跟随桌面';
}

export type MobileClaudeModel = ClaudeModel & { hint?: string };

export function claudeModelPicker(models: MobileClaudeModel[], selected?: string, conversation?: ClaudeConversation) {
  const follow = models.find(item => item.id === CLAUDE_FOLLOW);
  const observed = conversation?.model;
  const saved = conversation?.modelSelection;
  const modelId = selected ?? (saved && (saved !== CLAUDE_FOLLOW || follow) ? saved : undefined) ??
    (observed || follow?.id || '');
  const options = follow ? [...models] : [
    { id: '', label: conversation ? '保持会话当前模型' : 'CLI 默认模型' }, ...models.filter(item => !!item.id),
  ];
  // A previously used model may no longer be advertised. Keep its actual ID visible.
  if (modelId && !options.some(item => item.id === modelId)) options.push({ id: modelId, label: modelId });
  const current = options.find(item => item.id === modelId);
  const desktopLabel = follow?.resolvedModel
    ? claudeModelLabel(follow.resolvedModel, follow.resolvedModel) : undefined;
  const following = modelId === CLAUDE_FOLLOW;
  return {
    selected: modelId, following, options,
    label: following ? desktopLabel ?? '跟随桌面' : current?.label ?? modelId,
    desktopLabel, desktopEffort: follow?.defaultEffort, modelHint: follow?.hint,
    observedLabel: observed ? claudeModelLabel(observed, observed) : undefined,
  };
}
