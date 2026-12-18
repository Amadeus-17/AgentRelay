export type LoadedHistoryFile =
  | { type: 'image'; url: string }
  | { type: 'text'; name: string; text: string; truncated: boolean };
type Entry = {
  key: string; expires?: number; refs: number; started: boolean; bytes: number; used: number;
  load: () => Promise<LoadedHistoryFile>; promise: Promise<LoadedHistoryFile>;
  resolve: (value: LoadedHistoryFile) => void; reject: (error: unknown) => void;
  value?: LoadedHistoryFile;
};
const entries = new Map<string, Entry>();
const queue: Entry[] = [];
let running = 0;
const budget = 8 * 1024 * 1024;

function remove(entry: Entry) {
  if (entries.get(entry.key) !== entry) return;
  entries.delete(entry.key);
  if (entry.value?.type === 'image' && entry.value.url.startsWith('blob:')) URL.revokeObjectURL(entry.value.url);
}
function prune() {
  let total = [...entries.values()].reduce((n, entry) => n + entry.bytes, 0);
  for (const entry of [...entries.values()].sort((a, b) => a.used - b.used)) {
    if (entries.size <= 24 && total <= budget) break;
    if (entry.refs || !entry.value) continue;
    total -= entry.bytes;
    remove(entry);
  }
}
function storeImage(value: LoadedHistoryFile): { value: LoadedHistoryFile; bytes: number } {
  if (value.type === 'text') return { value, bytes: value.text.length * 2 };
  const match = /^data:(image\/(?:png|jpe?g|webp|gif|bmp|avif));base64,([A-Za-z0-9+/=\r\n]+)$/i.exec(value.url);
  if (!match || match[2].length > 1_500_000) throw new Error('图片超过手机预览限制，请在电脑查看原图。');
  const binary = atob(match[2]);
  const bytes = Uint8Array.from(binary, character => character.charCodeAt(0));
  return { value: { type: 'image', url: URL.createObjectURL(new Blob([bytes], { type: match[1] })) }, bytes: bytes.byteLength };
}
function drain() {
  while (running < 3 && queue.length) {
    const entry = queue.shift()!;
    if (!entry.refs || entries.get(entry.key) !== entry) {
      remove(entry); entry.reject(new Error('预览已关闭。')); continue;
    }
    entry.started = true; running++;
    void Promise.resolve().then(entry.load).then(raw => {
      const loaded = storeImage(raw);
      entry.value = loaded.value; entry.bytes = loaded.bytes; entry.used = Date.now(); entry.expires = Date.now() + 30_000;
      prune();
      if ([...entries.values()].reduce((n, item) => n + item.bytes, 0) > budget) throw new Error('当前图片较多，请关闭部分预览后重试。');
      entry.resolve(loaded.value);
      if (entries.get(entry.key) !== entry && loaded.value.type === 'image') URL.revokeObjectURL(loaded.value.url);
    }, error => { remove(entry); entry.reject(error); }).catch(error => {
      remove(entry); entry.reject(error);
    }).finally(() => { running--; prune(); drain(); });
  }
}

/** Releasing an unstarted request cancels it; running native reads are bounded and may finish into cache. */
export function acquireHistoryFile(key: string, load: () => Promise<LoadedHistoryFile>) {
  let entry = entries.get(key);
  if (entry?.value && !entry.refs && (entry.expires ?? 0) <= Date.now()) { remove(entry); entry = undefined; }
  if (!entry) {
    if (queue.length >= 32 || entries.size >= 48) return { promise: Promise.reject<LoadedHistoryFile>(new Error('图片请求较多，请稍后重试。')), release() {} };
    let resolve!: Entry['resolve'], reject!: Entry['reject'];
    const promise = new Promise<LoadedHistoryFile>((yes, no) => { resolve = yes; reject = no; });
    entry = { key, refs: 0, started: false, bytes: 0, used: Date.now(), load, promise, resolve, reject };
    entries.set(key, entry); queue.push(entry);
  }
  entry.refs++; entry.used = Date.now();
  const selected = entry;
  drain();
  let released = false;
  return { promise: entry.promise, release() {
    if (released) return; released = true;
    selected.refs = Math.max(0, selected.refs - 1);
    if (!selected.refs && !selected.started) {
      const index = queue.indexOf(selected);
      if (index >= 0) queue.splice(index, 1);
      remove(selected);
      selected.reject(new Error('预览已关闭。'));
    }
    prune(); drain();
  } };
}

if (typeof window !== 'undefined') window.addEventListener('agentrelay-forget', () => {
  for (const entry of entries.values()) remove(entry);
  for (const entry of queue.splice(0)) entry.reject(new Error('配对已解除。'));
});
