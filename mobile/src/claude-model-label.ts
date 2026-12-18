type ModelOption = { id: string; label: string };

const claudeFamily = /^(?:(?:anthropic[./])?claude[-_\s]+)?(opus|sonnet|haiku)(?=$|[-_.\s])[-_\s]*(.*)$/i;
const familyName: Record<string, string> = { opus: 'Opus', sonnet: 'Sonnet', haiku: 'Haiku' };

/** Format the control label only. Selection still sends the original model ID. */
export function claudeModelLabel(id: string | undefined, label: string, options: readonly ModelOption[] = []): string {
  if (!id) {
    if (label === '保持会话当前模型') return '当前';
    if (label === 'CLI 默认模型' || label === '会话默认模型') return '默认';
  }
  const byLabel = claudeFamily.exec(label.trim());
  const byId = claudeFamily.exec(id?.trim() ?? '');
  const family = (byLabel ?? byId)?.[1].toLowerCase();
  if (!family) return label;

  const sameFamily = options.filter(option =>
    (claudeFamily.exec(option.label.trim()) ?? claudeFamily.exec(option.id.trim()))?.[1].toLowerCase() === family);
  if (sameFamily.length < 2) return familyName[family];
  const suffix = (byLabel?.[2] || byId?.[2] || '').replace(/^(\d{1,2})-(\d{1,2})(?=\D|$)/, '$1.$2');
  return suffix ? `${familyName[family]} ${suffix}` : familyName[family];
}
