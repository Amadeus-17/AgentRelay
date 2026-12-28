import { useCallback, useEffect, useRef, useState } from 'react';

export type VoiceClipSlot =
  | 'greeting'
  | 'listening'
  | 'thinking'
  | 'reply_normal'
  | 'reply_experiment'
  | 'reply_uncertain'
  | 'dispatch_ready'
  | 'dispatch_done'
  | 'approval_alert'
  | 'tap';

export type SyncedVoicePack = Partial<Record<VoiceClipSlot, string[]>>;

export interface VoiceClipSlotInfo {
  slot: VoiceClipSlot;
  label: string;
  hint: string;
  fileHint: string;
}

export const VOICE_CLIP_SLOTS: VoiceClipSlotInfo[] = [
  { slot: 'greeting', label: '上线打招呼', hint: '进入 Amadeus 管家时播放', fileHint: 'greeting' },
  { slot: 'listening', label: '开始倾听', hint: '点语音输入时播放', fileHint: 'listening' },
  { slot: 'thinking', label: '思考查证中', hint: '检索四端对话与思考时', fileHint: 'thinking' },
  { slot: 'reply_normal', label: '日常答复', hint: '日常文字气泡弹出时', fileHint: 'reply_normal' },
  { slot: 'reply_experiment', label: '实验/科研答复', hint: '查证实验或切 Antigravity 时', fileHint: 'reply_experiment' },
  { slot: 'reply_uncertain', label: '缺证/异常提示', hint: '无原文依据或异常时', fileHint: 'reply_uncertain' },
  { slot: 'dispatch_ready', label: '待确认派发', hint: '弹出开新/续老对话卡片时', fileHint: 'dispatch_ready' },
  { slot: 'dispatch_done', label: '派发完成', hint: '跨端任务确认发出后', fileHint: 'dispatch_done' },
  { slot: 'approval_alert', label: '待审批提醒', hint: '检测到有待审批任务时', fileHint: 'approval_alert' },
  { slot: 'tap', label: '轻点立绘互动', hint: '多条经典台词随机轮播', fileHint: 'tap' },
];

interface StoredClip {
  id: string;
  slot: VoiceClipSlot;
  name: string;
  blob: Blob;
}

const DB_NAME = 'agentrelay-amadeus-clips-v1';
const STORE_NAME = 'clips';

function openClipsDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB unavailable'));
      return;
    }
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        const store = db.createObjectStore(STORE_NAME, { keyPath: 'id' });
        store.createIndex('slot', 'slot', { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('Failed to open clips DB'));
  });
}

async function listAllClips(): Promise<StoredClip[]> {
  try {
    const db = await openClipsDb();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).getAll();
      req.onsuccess = () => resolve((req.result as StoredClip[]) ?? []);
      req.onerror = () => reject(req.error);
    });
  } catch {
    return [];
  }
}

async function putClip(clip: StoredClip): Promise<void> {
  const db = await openClipsDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).put(clip);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function deleteSlotClips(slot?: VoiceClipSlot): Promise<void> {
  const db = await openClipsDb();
  const all = await listAllClips();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    for (const item of all) {
      if (!slot || item.slot === slot) store.delete(item.id);
    }
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export function inferVoiceSlotFromFilename(filename: string): VoiceClipSlot | null {
  const stem = filename.toLowerCase().replace(/\.[^.]+$/, '');
  for (const info of VOICE_CLIP_SLOTS) {
    if (stem === info.fileHint || stem.startsWith(info.fileHint + '_') || stem.startsWith(info.fileHint + '-')) {
      return info.slot;
    }
  }
  if (/hello|greet|hi|welcome/.test(stem)) return 'greeting';
  if (/listen|hear|yes|hai|hm/.test(stem)) return 'listening';
  if (/think|wait|check/.test(stem)) return 'thinking';
  if (/exp|data|science|lab/.test(stem)) return 'reply_experiment';
  if (/alert|warn|approv/.test(stem)) return 'approval_alert';
  if (/done|ok|finish|sent/.test(stem)) return 'dispatch_done';
  if (/confirm|dispatch|ready/.test(stem)) return 'dispatch_ready';
  if (/error|uncertain|huh|what/.test(stem)) return 'reply_uncertain';
  if (/reply|normal|answer/.test(stem)) return 'reply_normal';
  if (/tap|touch|tsun|poke|baka|kurisu/.test(stem)) return 'tap';
  return null;
}

const MUTE_KEY = 'agentrelay.amadeus.clipsMuted.v1';

export function useAmadeusVoiceClips(
  onMouthLevel?: (level: number) => void,
  syncedPack: SyncedVoicePack = {},
) {
  const [customCounts, setCustomCounts] = useState<Partial<Record<VoiceClipSlot, number>>>({});
  const [muted, setMutedState] = useState<boolean>(() => {
    try { return localStorage.getItem(MUTE_KEY) === '1'; } catch { return false; }
  });
  const [playingSlot, setPlayingSlot] = useState<VoiceClipSlot | null>(null);
  const customClipsRef = useRef<StoredClip[]>([]);
  const syncedPackRef = useRef<SyncedVoicePack>(syncedPack);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const decodedCacheRef = useRef<Map<string, AudioBuffer>>(new Map());
  const activeSourceRef = useRef<AudioBufferSourceNode | null>(null);
  const rafRef = useRef<number>(0);
  const playSeqRef = useRef<number>(0);
  const mutedRef = useRef<boolean>(muted);
  mutedRef.current = muted;
  const lastPickRef = useRef<Partial<Record<VoiceClipSlot, string>>>({});
  const mouthCbRef = useRef(onMouthLevel);
  mouthCbRef.current = onMouthLevel;
  syncedPackRef.current = syncedPack;

  const reload = useCallback(async () => {
    const all = await listAllClips();
    customClipsRef.current = all;
    const next: Partial<Record<VoiceClipSlot, number>> = {};
    for (const c of all) next[c.slot] = (next[c.slot] ?? 0) + 1;
    setCustomCounts(next);
  }, []);

  useEffect(() => { void reload(); }, [reload]);

  const stop = useCallback(() => {
    playSeqRef.current++;
    if (rafRef.current) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = 0;
    }
    try { activeSourceRef.current?.stop(); } catch { /* already stopped */ }
    activeSourceRef.current = null;
    setPlayingSlot(null);
    mouthCbRef.current?.(0);
  }, []);

  useEffect(() => () => {
    stop();
    decodedCacheRef.current.clear();
    void audioCtxRef.current?.close().catch(() => {});
  }, [stop]);

  const setMuted = useCallback((next: boolean) => {
    mutedRef.current = next;
    setMutedState(next);
    if (next) stop();
    try { localStorage.setItem(MUTE_KEY, next ? '1' : '0'); } catch { /* ignore */ }
  }, [stop]);

  const play = useCallback(async (slot: VoiceClipSlot) => {
    if (mutedRef.current) return false;
    const customCandidates = customClipsRef.current.filter(c => c.slot === slot);
    const builtinUrls = syncedPackRef.current[slot] ?? [];
    if (!customCandidates.length && !builtinUrls.length) return false;

    stop();
    const seq = playSeqRef.current;
    try {
      const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      if (!AudioCtx) return false;
      const ctx = audioCtxRef.current ?? new AudioCtx();
      audioCtxRef.current = ctx;
      if (ctx.state === 'suspended') {
        await ctx.resume().catch(() => {});
      }
      if (playSeqRef.current !== seq || mutedRef.current) return false;

      let decoded: AudioBuffer;
      if (customCandidates.length > 0) {
        const chosen = customCandidates[Math.floor(Math.random() * customCandidates.length)]!;
        const arrayBuf = await chosen.blob.arrayBuffer();
        decoded = await ctx.decodeAudioData(arrayBuf.slice(0));
      } else {
        // Avoid repeating the same clip twice in a row when a slot has multiple clips.
        const prev = lastPickRef.current[slot];
        const pool = builtinUrls.length > 1 ? builtinUrls.filter(u => u !== prev) : builtinUrls;
        const chosenUrl = pool[Math.floor(Math.random() * pool.length)]!;
        lastPickRef.current[slot] = chosenUrl;
        const cached = decodedCacheRef.current.get(chosenUrl);
        if (cached) {
          decoded = cached;
        } else {
          const resp = await fetch(chosenUrl);
          if (!resp.ok) return false;
          const arrayBuf = await resp.arrayBuffer();
          decoded = await ctx.decodeAudioData(arrayBuf.slice(0));
          decodedCacheRef.current.set(chosenUrl, decoded);
        }
      }
      if (playSeqRef.current !== seq || mutedRef.current) return false;

      const source = ctx.createBufferSource();
      source.buffer = decoded;
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      source.connect(analyser);
      analyser.connect(ctx.destination);
      activeSourceRef.current = source;
      setPlayingSlot(slot);

      const data = new Uint8Array(analyser.frequencyBinCount);
      const tick = () => {
        if (activeSourceRef.current !== source) return;
        analyser.getByteTimeDomainData(data);
        let sum = 0;
        for (let i = 0; i < data.length; i++) {
          const norm = (data[i]! - 128) / 128;
          sum += norm * norm;
        }
        const rms = Math.sqrt(sum / data.length);
        const level = Math.min(1, Math.max(0, (rms - 0.014) * 5.2));
        mouthCbRef.current?.(level);
        rafRef.current = requestAnimationFrame(tick);
      };
      source.onended = () => {
        if (activeSourceRef.current === source) {
          activeSourceRef.current = null;
          cancelAnimationFrame(rafRef.current);
          rafRef.current = 0;
          setPlayingSlot(null);
          mouthCbRef.current?.(0);
        }
      };
      source.start(0);
      rafRef.current = requestAnimationFrame(tick);
      return true;
    } catch {
      stop();
      return false;
    }
  }, [muted, stop]);

  const importFiles = useCallback(async (files: FileList | File[], explicitSlot?: VoiceClipSlot) => {
    let imported = 0;
    for (const file of Array.from(files)) {
      const slot = explicitSlot ?? inferVoiceSlotFromFilename(file.name);
      if (!slot) continue;
      const id = slot === 'tap' ? `tap:${file.name}:${file.size}` : `${slot}:primary`;
      await putClip({ id, slot, name: file.name, blob: file });
      imported++;
    }
    await reload();
    return imported;
  }, [reload]);

  const clearSlot = useCallback(async (slot?: VoiceClipSlot) => {
    stop();
    await deleteSlotClips(slot);
    await reload();
  }, [reload, stop]);

  const counts: Partial<Record<VoiceClipSlot, number>> = {};
  let syncedCount = 0;
  let customCount = 0;
  for (const info of VOICE_CLIP_SLOTS) {
    const s = syncedPack[info.slot]?.length ?? 0;
    const c = customCounts[info.slot] ?? 0;
    syncedCount += s;
    customCount += c;
    counts[info.slot] = c > 0 ? c : s;
  }
  const totalClips = Object.values(counts).reduce((sum, n) => sum + (n ?? 0), 0);

  return {
    counts,
    syncedCount,
    customCount,
    totalClips,
    muted,
    setMuted,
    playingSlot,
    play,
    stop,
    importFiles,
    clearSlot,
  };
}
