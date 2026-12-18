const values = new Map<string, unknown>();
const remembered = (key: string, value: unknown) => {
  values.delete(key); values.set(key, value);
  while (values.size > 256) values.delete(values.keys().next().value!);
};
if (typeof window !== 'undefined') window.addEventListener('agentrelay-forget', () => values.clear());
export function readPreference<T>(key: string): T | undefined {
  if (values.has(key)) return values.get(key) as T | undefined;
  try {
    const value = localStorage.getItem(key);
    const parsed = value && value.length <= 64_000 ? JSON.parse(value) as T : undefined;
    remembered(key, parsed);
    return parsed;
  } catch { return; }
}

export function writePreference(key: string, value: unknown) {
  remembered(key, value);
  try {
    if (value === undefined) localStorage.removeItem(key);
    else { const raw = JSON.stringify(value); if (raw.length <= 64_000) localStorage.setItem(key, raw); }
  } catch { /* Preferences still work for the current app session. */ }
}
