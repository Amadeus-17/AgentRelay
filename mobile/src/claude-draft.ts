import { useMemo, useSyncExternalStore } from 'react';
import { openCodexDraft } from './codex-drafts';

/** Never guess which environment owns an older draft. Allow only an explicit
 * transfer into an empty composer after the user has checked the destination. */
export function useClaudeDraft(origin: string, target: string, scope: string) {
  const draft = useMemo(() => openCodexDraft(origin, target, 'claude', scope), [origin, target, scope]);
  const legacy = useMemo(() => openCodexDraft(origin, target, 'claude'), [origin, target]);
  const current = useSyncExternalStore(draft.subscribe, draft.get);
  const old = useSyncExternalStore(legacy.subscribe, legacy.get);
  const restore = !current.text && old.text ? () => {
    const previous = legacy.get();
    if (!previous.text) return;
    draft.restoreOutbox(previous.text, []);
    legacy.edit('');
  } : undefined;
  return { draft, current, restore };
}
