import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core';
import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  ButlerActionProposal,
  ButlerBrainMode,
  ButlerConfig,
  ButlerDispatchReceipt,
  ButlerMood,
  ButlerOverview,
  ButlerProvider,
  ButlerStatePayload,
  ButlerThreadCard,
  ButlerTurn,
} from '../../gateway/src/shared/butler';
import { gateway } from './gateway';

export type {
  ButlerActionProposal,
  ButlerBrainMode,
  ButlerConfig,
  ButlerDispatchReceipt,
  ButlerMood,
  ButlerOverview,
  ButlerProvider,
  ButlerStatePayload,
  ButlerThreadCard,
  ButlerTurn,
};

interface ButlerSpeechNativePlugin {
  status(): Promise<{ available: boolean; offline: boolean; speaking: boolean }>;
  speak(input: { text: string; rate?: number; pitch?: number }): Promise<{ started: boolean; utteranceId?: string }>;
  stop(): Promise<{ stopped: boolean }>;
  addListener(
    event: 'speechProgress',
    handler: (ev: { state: 'start' | 'range' | 'done' | 'error'; utteranceId?: string; start?: number; end?: number }) => void,
  ): Promise<PluginListenerHandle>;
}

const nativeSpeech = registerPlugin<ButlerSpeechNativePlugin>('ButlerSpeech');
const isNative = Capacitor.isNativePlatform();

async function callButler<T>(
  origin: string,
  action: 'state' | 'refresh' | 'ask' | 'confirm' | 'cancel' | 'config' | 'clear',
  body?: Record<string, unknown>,
  refresh?: boolean,
): Promise<T> {
  if (isNative) {
    return (gateway as unknown as {
      butlerRequest(input: { gateway: string; action: string; body?: Record<string, unknown>; refresh?: boolean }): Promise<T>;
    }).butlerRequest({ gateway: origin, action, ...(body ? { body } : {}), ...(refresh ? { refresh } : {}) });
  }
  const url = action === 'state'
    ? `/api/butler/state${refresh ? '?refresh=1' : ''}`
    : `/api/butler/${action}`;
  const res = await fetch(url, action === 'state'
    ? { cache: 'no-store' }
    : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}), cache: 'no-store' });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(typeof data.error === 'string' ? data.error : `管家请求失败 (${res.status})`);
  return data as T;
}

export function cleanTextForSpeech(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, ' 代码片段请看屏幕。 ')
    .replace(/\[E\d+\]/gi, '')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/[A-Za-z]:\\[^\s]+/g, ' 路径请看证据卡 ')
    .replace(/[*#`_~>]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 800);
}

export function useButlerSpeech() {
  const [available, setAvailable] = useState(false);
  const [offline, setOffline] = useState(false);
  const [speakingId, setSpeakingId] = useState<string | null>(null);
  const [mouthPulse, setMouthPulse] = useState(0);
  const speakingRef = useRef<string | null>(null);

  useEffect(() => {
    let active = true;
    let listener: PluginListenerHandle | undefined;
    if (isNative) {
      void nativeSpeech.status().then(s => {
        if (active) { setAvailable(s.available); setOffline(s.offline); }
      }).catch(() => {});
      void nativeSpeech.addListener('speechProgress', ev => {
        if (!active) return;
        if (ev.state === 'start') {
          setMouthPulse(p => p + 1);
        } else if (ev.state === 'range') {
          setMouthPulse(p => p + 1);
        } else if (ev.state === 'done' || ev.state === 'error') {
          speakingRef.current = null;
          setSpeakingId(null);
        }
      }).then(h => { listener = h; }).catch(() => {});
    } else if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      setAvailable(true);
      setOffline(true);
    }
    return () => {
      active = false;
      void listener?.remove();
    };
  }, []);

  const stop = useCallback(async () => {
    speakingRef.current = null;
    setSpeakingId(null);
    if (isNative) {
      await nativeSpeech.stop().catch(() => {});
    } else if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      window.speechSynthesis.cancel();
    }
  }, []);

  const speak = useCallback(async (turnId: string, rawText: string) => {
    const clean = cleanTextForSpeech(rawText);
    if (!clean) return;
    if (speakingRef.current === turnId) {
      await stop();
      return;
    }
    speakingRef.current = turnId;
    setSpeakingId(turnId);
    if (isNative) {
      const res = await nativeSpeech.speak({ text: clean, rate: 1.05, pitch: 1.04 }).catch(() => ({ started: false }));
      if (!res.started) {
        speakingRef.current = null;
        setSpeakingId(null);
      }
    } else if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      window.speechSynthesis.cancel();
      const utter = new SpeechSynthesisUtterance(clean);
      utter.lang = 'zh-CN';
      utter.rate = 1.05;
      utter.onboundary = () => setMouthPulse(p => p + 1);
      utter.onend = () => { if (speakingRef.current === turnId) { speakingRef.current = null; setSpeakingId(null); } };
      utter.onerror = () => { if (speakingRef.current === turnId) { speakingRef.current = null; setSpeakingId(null); } };
      window.speechSynthesis.speak(utter);
    }
  }, [stop]);

  return { available, offline, speakingId, mouthPulse, speak, stop };
}

export type AvatarSlot = 'default' | 'thinking' | 'speaking' | 'alert';
export type CustomAvatarPack = Partial<Record<AvatarSlot, string>>;

const AVATAR_PACK_KEY = 'agentrelay.butler.avatarPack.v1';
const SHELL_ENABLED_KEY = 'agentrelay.butler.shellEnabled.v1';

export function useButlerAvatarPack() {
  const [pack, setPack] = useState<CustomAvatarPack>(() => {
    try {
      const saved = localStorage.getItem(AVATAR_PACK_KEY);
      return saved ? JSON.parse(saved) as CustomAvatarPack : {};
    } catch { return {}; }
  });
  const [shellEnabled, setShellEnabledState] = useState<boolean>(() => {
    try {
      const saved = localStorage.getItem(SHELL_ENABLED_KEY);
      return saved === null ? true : saved === '1';
    } catch { return true; }
  });

  const setShellEnabled = useCallback((next: boolean) => {
    setShellEnabledState(next);
    try { localStorage.setItem(SHELL_ENABLED_KEY, next ? '1' : '0'); } catch { /* ignore */ }
  }, []);

  const importImage = useCallback(async (slot: AvatarSlot, file: File) => {
    if (!file.type.startsWith('image/')) throw new Error('请选择图片文件（PNG/JPG/WebP）。');
    const dataUrl = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(new Error('读取图片失败。'));
      reader.readAsDataURL(file);
    });
    // Resize locally to <= 384px so portraits stay crisp while keeping local storage tiny.
    const resized = await new Promise<string>((resolve) => {
      const img = new Image();
      img.onload = () => {
        const maxSide = 384;
        const scale = Math.min(1, maxSide / Math.max(img.width || 1, img.height || 1));
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(img.width * scale));
        canvas.height = Math.max(1, Math.round(img.height * scale));
        const ctx = canvas.getContext('2d');
        if (!ctx) { resolve(dataUrl); return; }
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        resolve(canvas.toDataURL('image/webp', 0.86));
      };
      img.onerror = () => resolve(dataUrl);
      img.src = dataUrl;
    });
    setPack(prev => {
      const next = { ...prev, [slot]: resized };
      try { localStorage.setItem(AVATAR_PACK_KEY, JSON.stringify(next)); } catch { /* ignore */ }
      return next;
    });
  }, []);

  const clearPack = useCallback(() => {
    setPack({});
    try { localStorage.removeItem(AVATAR_PACK_KEY); } catch { /* ignore */ }
  }, []);

  return { pack, shellEnabled, setShellEnabled, importImage, clearPack };
}

export function useButler(origin: string | undefined, connected: boolean) {
  const [state, setState] = useState<ButlerStatePayload | null>(null);
  const [loading, setLoading] = useState(false);
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState('');

  const load = useCallback(async (refresh = false) => {
    if (!origin || !connected) return;
    setLoading(true);
    try {
      const payload = await callButler<ButlerStatePayload>(origin, 'state', undefined, refresh);
      setState(payload);
      setError('');
    } catch (err) {
      setError(err instanceof Error ? err.message : '暂时无法加载 Amadeus 管家。');
    } finally {
      setLoading(false);
    }
  }, [origin, connected]);

  useEffect(() => {
    if (origin && connected) void load(false);
  }, [origin, connected, load]);

  const ask = useCallback(async (text: string, brainMode?: ButlerBrainMode) => {
    if (!origin || !connected || asking) return null;
    setAsking(true);
    setError('');
    try {
      const res = await callButler<{
        userTurn: ButlerTurn;
        assistantTurn: ButlerTurn;
        overview: ButlerOverview;
        brains: ButlerStatePayload['brains'];
      }>(origin, 'ask', { text, ...(brainMode ? { brainMode } : {}) });
      setState(prev => prev ? {
        ...prev,
        overview: res.overview,
        brains: res.brains,
        turns: [...prev.turns, res.userTurn, res.assistantTurn],
      } : prev);
      return res.assistantTurn;
    } catch (err) {
      setError(err instanceof Error ? err.message : '管家思考失败，请重试。');
      return null;
    } finally {
      setAsking(false);
    }
  }, [origin, connected, asking]);

  const confirmPlan = useCallback(async (input: {
    planId: string;
    text?: string;
    provider?: ButlerProvider;
    action?: 'create' | 'continue';
    conversationId?: string;
    projectId?: string;
    cwd?: string;
    wslPath?: string;
    model?: string;
    effort?: string;
  }) => {
    if (!origin || !connected) throw new Error('尚未连接到电脑。');
    const res = await callButler<{ proposal: ButlerActionProposal; receipt: ButlerDispatchReceipt }>(origin, 'confirm', input);
    setState(prev => prev ? {
      ...prev,
      turns: prev.turns.map(t => t.proposal?.planId === input.planId ? { ...t, proposal: res.proposal } : t),
    } : prev);
    return res;
  }, [origin, connected]);

  const cancelPlan = useCallback(async (planId: string) => {
    if (!origin || !connected) return;
    const res = await callButler<{ proposal: ButlerActionProposal }>(origin, 'cancel', { planId });
    setState(prev => prev ? {
      ...prev,
      turns: prev.turns.map(t => t.proposal?.planId === planId ? { ...t, proposal: res.proposal } : t),
    } : prev);
  }, [origin, connected]);

  const updateConfig = useCallback(async (patch: Partial<ButlerConfig>) => {
    if (!origin || !connected) return;
    const res = await callButler<{ config: ButlerConfig }>(origin, 'config', patch as Record<string, unknown>);
    setState(prev => prev ? { ...prev, config: res.config } : prev);
  }, [origin, connected]);

  const clearHistory = useCallback(async () => {
    if (!origin || !connected) return;
    await callButler<{ ok: boolean }>(origin, 'clear', {});
    setState(prev => prev ? {
      ...prev,
      turns: [],
      brains: { claudeSessionActive: false, antigravitySessionActive: false },
    } : prev);
  }, [origin, connected]);

  return { state, loading, asking, error, load, ask, confirmPlan, cancelPlan, updateConfig, clearHistory };
}
