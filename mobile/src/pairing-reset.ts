import { clearCodexDrafts } from './codex-drafts';
import { clearPairingLocalStorage } from './mobile-storage';

// Outside the user-data prefixes so partial cleanup can be retried on startup.
const marker = 'agentrelay.forget.pending';
let forgetting = false;
export const pairingResetPending = () => forgetting;

function clearConfirmedPairing() {
  clearCodexDrafts();
  window.dispatchEvent(new Event('agentrelay-forget'));
  clearPairingLocalStorage();
  localStorage.removeItem(marker);
}

export function recoverPairingReset(saved: { phase: string; recoveryReason?: string }) {
  if (typeof window === 'undefined' || forgetting) return;
  try { if (!localStorage.getItem(marker)) return; } catch { return; }
  // A lost key or an upgrade is not confirmation of an explicit unpair.
  if (saved.phase === 'unpaired' && !saved.recoveryReason) clearConfirmedPairing();
  else localStorage.removeItem(marker);
}

export async function forgetPairing<T extends { phase: string }>(forget: () => Promise<T>): Promise<T> {
  if (forgetting) throw new Error('正在解除配对。');
  forgetting = true;
  try {
    // Writing the recovery marker is best effort. A full store must not make
    // it impossible for the user to forget a pairing.
    try { localStorage.setItem(marker, '1'); } catch { /* No writable store. */ }
    let next: T;
    try { next = await forget(); }
    catch (error) {
      try { localStorage.removeItem(marker); } catch { /* Recheck on startup. */ }
      throw error;
    }
    if (next.phase === 'unpaired') clearConfirmedPairing();
    else localStorage.removeItem(marker);
    return next;
  } finally { forgetting = false; }
}
