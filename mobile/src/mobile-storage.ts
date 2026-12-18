const disposablePrefix = 'agentrelay.workbench.v1:';
const chatCachePrefix = 'agentrelay.chat-cache.v1:';
const cacheBudget = 256_000;
const disposableKey = (key: string) => key.startsWith(disposablePrefix) || key.startsWith(chatCachePrefix);
const ownedKey = (key: string) => key.startsWith('deskduo:') || key.startsWith('deskduo-antigravity-control:') || key.startsWith('agentrelay:') || disposableKey(key);

export function clearDisposableCaches(storage: Storage = localStorage) {
  const keys = Array.from({ length: storage.length }, (_, index) => storage.key(index));
  for (const key of keys) if (key && disposableKey(key)) storage.removeItem(key);
}

/** Cache eviction must never delete drafts or operation receipts to make a write fit. */
export function writeCriticalStorage(key: string, value: string, storage: Storage = localStorage) {
  try { storage.setItem(key, value); }
  catch {
    clearDisposableCaches(storage);
    storage.setItem(key, value);
  }
}

export function writeWorkbenchCache(key: string, value: string, storage: Storage = localStorage) {
  if (!key.startsWith(disposablePrefix)) throw new Error('Invalid cache scope');
  if (value.length > cacheBudget) { storage.removeItem(key); return; }
  const keys = Array.from({ length: storage.length }, (_, index) => storage.key(index))
    .filter((name): name is string => Boolean(name?.startsWith(disposablePrefix)) && name !== key);
  let total = value.length + keys.reduce((n, name) => n + (storage.getItem(name)?.length ?? 0), 0);
  for (const name of keys) {
    if (total <= cacheBudget) break;
    total -= storage.getItem(name)?.length ?? 0;
    storage.removeItem(name);
  }
  try { storage.setItem(key, value); } catch { storage.removeItem(key); }
}

export function clearPairingLocalStorage(storage: Storage = localStorage) {
  const keys = Array.from({ length: storage.length }, (_, index) => storage.key(index));
  for (const key of keys) if (key && ownedKey(key)) storage.removeItem(key);
}
