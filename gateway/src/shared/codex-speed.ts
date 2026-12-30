/** Native Model.serviceTiers supersedes the earlier additionalSpeedTiers. */
export type CodexSpeed = 'default' | 'priority';

export function offersFast(model: unknown): boolean {
  if (!model || typeof model !== 'object') return false;
  const row = model as Record<string, unknown>;
  if (row.hidden === true || row.isLocked === true || row.locked === true) return false;
  if (Array.isArray(row.serviceTiers) && row.serviceTiers.length) {
    return row.serviceTiers.some(tier => tier?.id === 'priority' && tier.locked !== true && tier.isLocked !== true);
  }
  return Array.isArray(row.additionalSpeedTiers) && row.additionalSpeedTiers.includes('fast');
}

export function codexSpeed(value: unknown): CodexSpeed | undefined {
  if (value === 'priority' || value === 'fast') return 'priority';
  return value === 'default' ? 'default' : undefined;
}
