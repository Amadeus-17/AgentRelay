import { Capacitor } from '@capacitor/core';
import * as PIXI from 'pixi.js';
import { useEffect, useRef, useState } from 'react';
import type { ButlerMood } from '../butler';
import type { SyncedVoicePack, VoiceClipSlot } from '../butler-audio';
import { gateway } from '../gateway';

interface Live2dSyncResult {
  ready: boolean;
  modelId?: string;
  corePath?: string;
  modelPath?: string;
  backdropPath?: string;
  logoPath?: string;
  voiceClips?: Record<string, string[]>;
  credit?: string;
}

interface Live2dProgressEvent {
  done: number;
  total: number;
  bytesDone: number;
  bytesTotal: number;
}

const isNative = Capacitor.isNativePlatform();
let coreLoadPromise: Promise<void> | undefined;

function loadCubismCoreScript(src: string): Promise<void> {
  if ((window as unknown as { Live2DCubismCore?: unknown }).Live2DCubismCore) {
    return Promise.resolve();
  }
  if (coreLoadPromise) return coreLoadPromise;
  coreLoadPromise = new Promise<void>((resolve, reject) => {
    const script = document.createElement('script');
    script.src = src;
    script.async = true;
    script.onload = () => {
      const deadline = Date.now() + 5000;
      const check = () => {
        if ((window as unknown as { Live2DCubismCore?: unknown }).Live2DCubismCore) {
          resolve();
        } else if (Date.now() > deadline) {
          reject(new Error('Live2D Cubism Core 初始化超时'));
        } else {
          setTimeout(check, 40);
        }
      };
      check();
    };
    script.onerror = () => {
      coreLoadPromise = undefined;
      reject(new Error('无法加载 Live2D Cubism Core'));
    };
    document.head.appendChild(script);
  });
  return coreLoadPromise;
}

// AiPoetKurisu built-in switches: enable clean Amadeus lab-coat look and hide legacy overlay icons.
const FIXED_MODEL_PARAMS: Array<[string, number]> = [
  ['logo', 0.01],
  ['music', 0],
  ['guan_yu_zuo_zhe_', 0],
  ['zuo_zhe', 0],
  ['hu_dong', 1],
  ['amadeus', 1],
  ['connect_select', 1],
  ['xl', 1],
  ['bj', 0],
];

// Map Butler moods to AiPoetKurisu native expressions & motions.
const MOOD_TO_EXPRESSION: Record<ButlerMood, string> = {
  idle: 'neutral',
  listening: 'smile1',
  thinking: 'unhappy',
  speaking: 'smile2',
  happy: 'joy',
  alert: 'surprise',
  uncertain: 'shy',
};

const MOOD_TO_MOTION: Partial<Record<ButlerMood, string>> = {
  listening: 'smile1',
  thinking: 'unhappy',
  speaking: 'random3',
  happy: 'joy',
  alert: 'surprise',
  uncertain: 'shy',
};

const TAP_MOTIONS = ['random2', 'shy', 'shy2', 'anger', 'smile1', 'surprise', 'random4'];

function toVoicePackUrls(raw: Record<string, string[]> | undefined, mapUrl: (p: string) => string): SyncedVoicePack {
  const out: SyncedVoicePack = {};
  if (!raw) return out;
  for (const [slot, list] of Object.entries(raw)) {
    if (!Array.isArray(list) || !list.length) continue;
    out[slot as VoiceClipSlot] = list.map(mapUrl);
  }
  return out;
}

export function Live2dStage({
  origin,
  connected,
  mood,
  mouthLevelRef,
  bubbleTyping,
  bubbleOpen,
  onVoicePackReady,
  onTapCharacter,
}: {
  origin: string | undefined;
  connected: boolean;
  mood: ButlerMood;
  mouthLevelRef: React.MutableRefObject<number>;
  bubbleTyping: boolean;
  bubbleOpen: boolean;
  onVoicePackReady?: (pack: SyncedVoicePack) => void;
  onTapCharacter?: () => void;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const modelRef = useRef<any>(null);
  const appRef = useRef<PIXI.Application | null>(null);
  const moodRef = useRef(mood);
  const typingRef = useRef(bubbleTyping);
  const bubbleOpenRef = useRef(bubbleOpen);
  const voiceCbRef = useRef(onVoicePackReady);
  moodRef.current = mood;
  typingRef.current = bubbleTyping;
  bubbleOpenRef.current = bubbleOpen;
  voiceCbRef.current = onVoicePackReady;

  const [phase, setPhase] = useState<'syncing' | 'loading' | 'ready' | 'fallback'>('syncing');
  const [progressText, setProgressText] = useState('正在连接 Amadeus 终端并校验立绘与语音包…');
  const [backdropUrl, setBackdropUrl] = useState('');
  const [logoUrl, setLogoUrl] = useState('');

  // Portrait framing tuned for AiPoetKurisu lab-coat bust model (Steins;Gate 0 Amadeus style).
  const layoutModel = () => {
    const app = appRef.current;
    const model = modelRef.current;
    if (!app || !model) return;
    const w = app.renderer.width / app.renderer.resolution;
    const h = app.renderer.height / app.renderer.resolution;
    const rawW = model.internalModel?.width || model.width || 1000;
    const rawH = model.internalModel?.height || model.height || 1000;
    const scale = Math.min(h * 0.88 / rawH, w * 1.15 / rawW) * 0.96;
    model.scale.set(scale);
    model.anchor.set(0.5, 0.5);
    model.x = bubbleOpenRef.current ? w * 0.36 : w * 0.5;
    model.y = h * 0.46;
  };

  useEffect(() => {
    layoutModel();
  }, [bubbleOpen]);

  useEffect(() => {
    const model = modelRef.current;
    if (!model) return;
    const exp = MOOD_TO_EXPRESSION[mood] ?? 'neutral';
    try { void model.expression(exp); } catch { /* ignore */ }
    const motion = MOOD_TO_MOTION[mood];
    if (motion) {
      try { void model.motion(motion); } catch { /* ignore */ }
    }
  }, [mood]);

  useEffect(() => {
    if (!origin || !connected) return;
    let cancelled = false;
    let progressHandle: { remove(): Promise<void> } | undefined;

    const mount = async () => {
      setPhase('syncing');
      setProgressText('正在校验 Amadeus 立绘与原声语音缓存…');
      let coreUrl = '';
      let modelUrl = '';

      try {
        if (isNative) {
          progressHandle = await (gateway as unknown as {
            addListener(ev: 'butlerAssetProgress', cb: (p: Live2dProgressEvent) => void): Promise<{ remove(): Promise<void> }>;
          }).addListener('butlerAssetProgress', p => {
            if (cancelled) return;
            const pct = p.bytesTotal > 0 ? Math.min(99, Math.round((p.bytesDone / p.bytesTotal) * 100))
              : Math.round((p.done / Math.max(1, p.total)) * 100);
            setProgressText(`首次同步 Amadeus 立绘与 10 组状态语音 ${pct}%（约 5 MB，仅首次同步）`);
          });
          const synced = await (gateway as unknown as {
            syncButlerLive2d(input: { gateway: string }): Promise<Live2dSyncResult>;
          }).syncButlerLive2d({ gateway: origin });
          if (cancelled) return;
          if (!synced.ready || !synced.corePath || !synced.modelPath) {
            setPhase('fallback');
            return;
          }
          coreUrl = Capacitor.convertFileSrc(synced.corePath);
          modelUrl = Capacitor.convertFileSrc(synced.modelPath);
          if (synced.backdropPath) setBackdropUrl(Capacitor.convertFileSrc(synced.backdropPath));
          if (synced.logoPath) setLogoUrl(Capacitor.convertFileSrc(synced.logoPath));
          voiceCbRef.current?.(toVoicePackUrls(synced.voiceClips, p => Capacitor.convertFileSrc(p)));
        } else {
          const manifest = await (await fetch('/api/butler/live2d/manifest', { cache: 'no-store' })).json();
          if (cancelled || !manifest?.ready) {
            setPhase('fallback');
            return;
          }
          coreUrl = `/api/butler/live2d/file/${manifest.coreFile}`;
          modelUrl = `/api/butler/live2d/file/${manifest.modelEntry}`;
          if (manifest.backdropFile) setBackdropUrl(`/api/butler/live2d/file/${manifest.backdropFile}`);
          if (manifest.logoFile) setLogoUrl(`/api/butler/live2d/file/${manifest.logoFile}`);
          voiceCbRef.current?.(toVoicePackUrls(manifest.voiceClips, p => `/api/butler/live2d/file/${p}`));
        }

        setPhase('loading');
        setProgressText('正在接入 Amadeus 神经接口…');
        await loadCubismCoreScript(coreUrl);
        if (cancelled) return;

        (window as unknown as { PIXI: typeof PIXI }).PIXI = PIXI;
        const { Live2DModel } = await import('pixi-live2d-display/cubism4');
        if (cancelled) return;

        const host = containerRef.current;
        if (!host) return;
        const rect = host.getBoundingClientRect();
        const app = new PIXI.Application({
          width: Math.max(300, rect.width || window.innerWidth),
          height: Math.max(400, rect.height || window.innerHeight),
          backgroundAlpha: 0,
          antialias: true,
          autoDensity: true,
          resolution: Math.min(window.devicePixelRatio || 1, 2),
        });
        host.innerHTML = '';
        host.appendChild(app.view as HTMLCanvasElement);
        appRef.current = app;

        const model = await Live2DModel.from(modelUrl, { autoInteract: false });
        if (cancelled) {
          model.destroy();
          app.destroy(true);
          return;
        }
        modelRef.current = model;
        app.stage.addChild(model as unknown as PIXI.DisplayObject);
        layoutModel();

        // Enforce clean Amadeus lab-coat switches before every Cubism update.
        const applyFixedParams = () => {
          const coreModel = model.internalModel?.coreModel as any;
          if (!coreModel || typeof coreModel.setParameterValueById !== 'function') return;
          for (const [id, value] of FIXED_MODEL_PARAMS) {
            coreModel.setParameterValueById(id, value);
          }
        };
        applyFixedParams();
        try {
          void model.expression(MOOD_TO_EXPRESSION[moodRef.current] ?? 'neutral');
          void model.motion('random1');
        } catch { /* ignore */ }

        // Smooth lip-sync (voice audio RMS or typewriter), natural blinking, subtle breathing & head sway.
        let smoothedMouth = 0;
        let phaseClock = 0;
        let blinkCooldown = 2.8;
        let blinkProgress = -1;

        app.ticker.add((delta: number) => {
          const dtSec = Math.min(0.1, delta / 60);
          phaseClock += dtSec;

          const audioLevel = mouthLevelRef.current;
          const targetMouth = audioLevel > 0.015
            ? Math.min(1, audioLevel * 1.15)
            : typingRef.current
              ? 0.16 + 0.25 * Math.abs(Math.sin(phaseClock * 11.5) * Math.cos(phaseClock * 6.2))
              : 0;
          smoothedMouth += (targetMouth - smoothedMouth) * Math.min(1, delta * 0.42);

          // Natural blinking every 3.2 - 5.4s
          let eyeOpen = 1;
          if (blinkProgress >= 0) {
            blinkProgress += dtSec;
            const dur = 0.18;
            if (blinkProgress >= dur) {
              blinkProgress = -1;
              blinkCooldown = 3.2 + Math.random() * 2.2;
            } else {
              const t = blinkProgress / dur;
              eyeOpen = t < 0.5 ? 1 - t * 2 : (t - 0.5) * 2;
            }
          } else {
            blinkCooldown -= dtSec;
            if (blinkCooldown <= 0) blinkProgress = 0;
          }

          try {
            const coreModel = model.internalModel?.coreModel as any;
            if (coreModel && typeof coreModel.setParameterValueById === 'function') {
              for (const [id, value] of FIXED_MODEL_PARAMS) {
                coreModel.setParameterValueById(id, value);
              }
              coreModel.setParameterValueById('ParamMouthOpenY', Math.max(0, Math.min(1, smoothedMouth)));
              if (smoothedMouth > 0.05) {
                coreModel.setParameterValueById('ParamMouthForm', Math.min(1, 0.25 + smoothedMouth * 0.5));
              }
              coreModel.setParameterValueById('ParamEyeLOpen', eyeOpen);
              coreModel.setParameterValueById('ParamEyeROpen', eyeOpen);
              coreModel.setParameterValueById('ParamBreath', (Math.sin(phaseClock * 2.1) + 1) * 0.5);
              coreModel.setParameterValueById('ParamAngleX', Math.sin(phaseClock * 0.7) * 4.5);
              coreModel.setParameterValueById('ParamAngleY', Math.cos(phaseClock * 0.55) * 2.4);
            }
          } catch { /* ignore */ }
        });

        const onResize = () => {
          const r = host.getBoundingClientRect();
          if (r.width > 0 && r.height > 0) {
            app.renderer.resize(r.width, r.height);
            layoutModel();
          }
        };
        const onVisibility = () => {
          if (document.hidden) app.ticker.stop();
          else app.ticker.start();
        };
        window.addEventListener('resize', onResize);
        document.addEventListener('visibilitychange', onVisibility);
        setPhase('ready');

        return () => {
          window.removeEventListener('resize', onResize);
          document.removeEventListener('visibilitychange', onVisibility);
        };
      } catch {
        if (appRef.current) {
          try { appRef.current.destroy(true); } catch { /* ignore */ }
          appRef.current = null;
        }
        if (!cancelled) setPhase('fallback');
      }
    };

    let cleanupEvents: (() => void) | undefined;
    void mount().then(fn => {
      if (cancelled) fn?.();
      else cleanupEvents = fn;
    });

    return () => {
      cancelled = true;
      cleanupEvents?.();
      void progressHandle?.remove();
      if (modelRef.current) {
        try { modelRef.current.destroy(); } catch { /* ignore */ }
        modelRef.current = null;
      }
      if (appRef.current) {
        try { appRef.current.destroy(true); } catch { /* ignore */ }
        appRef.current = null;
      }
    };
  }, [origin, connected, mouthLevelRef]);

  const handleStageTap = (e: React.PointerEvent<HTMLDivElement>) => {
    const model = modelRef.current;
    if (model) {
      const rect = e.currentTarget.getBoundingClientRect();
      try {
        model.focus(e.clientX - rect.left, e.clientY - rect.top);
        const pick = TAP_MOTIONS[Math.floor(Math.random() * TAP_MOTIONS.length)]!;
        void model.motion(pick);
      } catch { /* ignore */ }
    }
    onTapCharacter?.();
  };

  return <div className="dd-amadeus-stage" onPointerDown={handleStageTap}>
    {backdropUrl ? (
      <img className="dd-amadeus-backdrop-img" src={backdropUrl} alt="" aria-hidden="true" />
    ) : (
      <div className="dd-amadeus-grid" aria-hidden="true" />
    )}
    <div className="dd-amadeus-scanlines" aria-hidden="true" />
    <div className="dd-amadeus-canvas-host" ref={containerRef} />

    {logoUrl && phase === 'ready' && (
      <img className="dd-amadeus-watermark" src={logoUrl} alt="Amadeus" aria-hidden="true" />
    )}

    {phase !== 'ready' && (
      <div className="dd-amadeus-stage-overlay">
        {logoUrl ? (
          <img className="dd-amadeus-boot-logo" src={logoUrl} alt="Amadeus" />
        ) : (
          <div className="dd-amadeus-emblem-ring" data-loading={phase !== 'fallback' ? 'true' : undefined}>
            <span>A</span>
          </div>
        )}
        <p className="dd-amadeus-stage-hint">
          {phase === 'fallback'
            ? 'Amadeus 终端待命中（电脑端未检测到 Live2D 目录时自动降级展示）'
            : progressText}
        </p>
      </div>
    )}
  </div>;
}
