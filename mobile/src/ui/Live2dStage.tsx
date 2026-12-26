import { Capacitor } from '@capacitor/core';
import * as PIXI from 'pixi.js';
import { useEffect, useRef, useState } from 'react';
import type { ButlerMood } from '../butler';
import { gateway } from '../gateway';

interface Live2dSyncResult {
  ready: boolean;
  corePath?: string;
  modelPath?: string;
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
      // Wait briefly if Cubism Core WASM initializes asynchronously.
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

const MOOD_TO_EXPRESSION: Record<ButlerMood, string> = {
  idle: 'calm',
  listening: 'waiting',
  thinking: 'thinking',
  speaking: 'soft',
  happy: 'pleased',
  alert: 'alert',
  uncertain: 'flustered',
};

const MOOD_TO_MOTION: Partial<Record<ButlerMood, string>> = {
  listening: 'notice',
  thinking: 'Posture',
  speaking: 'nod',
  happy: 'Brighten',
  alert: 'startle',
  uncertain: 'tilt',
};

const TAP_MOTIONS = ['wink', 'giggle', 'shy', 'Flustered', 'oh', 'nod'];

export function Live2dStage({
  origin,
  connected,
  mood,
  mouthLevelRef,
  bubbleTyping,
  bubbleOpen,
  onTapCharacter,
}: {
  origin: string | undefined;
  connected: boolean;
  mood: ButlerMood;
  mouthLevelRef: React.MutableRefObject<number>;
  bubbleTyping: boolean;
  bubbleOpen: boolean;
  onTapCharacter?: () => void;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const modelRef = useRef<any>(null);
  const appRef = useRef<PIXI.Application | null>(null);
  const moodRef = useRef(mood);
  const typingRef = useRef(bubbleTyping);
  const bubbleOpenRef = useRef(bubbleOpen);
  moodRef.current = mood;
  typingRef.current = bubbleTyping;
  bubbleOpenRef.current = bubbleOpen;

  const [phase, setPhase] = useState<'syncing' | 'loading' | 'ready' | 'fallback'>('syncing');
  const [progressText, setProgressText] = useState('正在准备牧濑红莉栖 Live2D 模型…');
  const [credit, setCredit] = useState('');

  // Layout helper: shifts Kurisu smoothly left when side bubble is open so her face stays unobstructed.
  const layoutModel = () => {
    const app = appRef.current;
    const model = modelRef.current;
    if (!app || !model) return;
    const w = app.renderer.width / app.renderer.resolution;
    const h = app.renderer.height / app.renderer.resolution;
    const rawW = model.internalModel?.width || model.width || 1600;
    const rawH = model.internalModel?.height || model.height || 3200;
    // Portrait upper-body framing: show head, shoulders, jacket and tie clearly.
    const scale = Math.max(h * 1.38 / rawH, w * 0.92 / rawW);
    model.scale.set(scale);
    model.anchor.set(0.5, 0.08);
    model.x = bubbleOpenRef.current ? w * 0.34 : w * 0.5;
    model.y = h * 0.04;
  };

  useEffect(() => {
    layoutModel();
  }, [bubbleOpen]);

  // Apply expression & motion changes whenever Butler mood changes.
  useEffect(() => {
    const model = modelRef.current;
    if (!model) return;
    const exp = MOOD_TO_EXPRESSION[mood] ?? 'calm';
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
      setProgressText('正在校验红莉栖 Live2D 模型缓存…');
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
            setProgressText(`首次同步牧濑红莉栖 Live2D 模型 ${pct}%（仅首次下载，后续秒开）`);
          });
          const synced = await (gateway as unknown as {
            syncButlerLive2d(input: { gateway: string }): Promise<Live2dSyncResult>;
          }).syncButlerLive2d({ gateway: origin });
          if (cancelled) return;
          if (!synced.ready || !synced.corePath || !synced.modelPath) {
            setPhase('fallback');
            return;
          }
          setCredit(synced.credit ?? '');
          coreUrl = Capacitor.convertFileSrc(synced.corePath);
          modelUrl = Capacitor.convertFileSrc(synced.modelPath);
        } else {
          const manifest = await (await fetch('/api/butler/live2d/manifest', { cache: 'no-store' })).json();
          if (cancelled || !manifest?.ready) {
            setPhase('fallback');
            return;
          }
          setCredit(manifest.credit ?? '');
          coreUrl = `/api/butler/live2d/file/${manifest.coreFile}`;
          modelUrl = `/api/butler/live2d/file/${manifest.modelEntry}`;
        }

        setPhase('loading');
        setProgressText('正在启动 Amadeus Live2D 引擎…');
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

        // Start with Kurisu greeting motion & calm expression.
        try {
          void model.expression(MOOD_TO_EXPRESSION[moodRef.current] ?? 'calm');
          void model.motion('hello');
        } catch { /* ignore */ }

        // Drive ParamMouthOpenY smoothly from voice-clip audio RMS or gentle typewriter talking pulse.
        let smoothedMouth = 0;
        let phaseClock = 0;
        app.ticker.add((delta: number) => {
          phaseClock += delta * 0.08;
          const audioLevel = mouthLevelRef.current;
          const target = audioLevel > 0.02
            ? audioLevel
            : typingRef.current
              ? 0.16 + 0.24 * Math.abs(Math.sin(phaseClock * 3.1) * Math.cos(phaseClock * 1.7))
              : 0;
          smoothedMouth += (target - smoothedMouth) * Math.min(1, delta * 0.35);
          try {
            const coreModel = model.internalModel?.coreModel as any;
            if (coreModel && typeof coreModel.setParameterValueById === 'function') {
              coreModel.setParameterValueById('ParamMouthOpenY', Math.max(0, Math.min(1, smoothedMouth)));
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
        if (!cancelled) setPhase('fallback');
      }
    };

    let cleanupEvents: (() => void) | undefined;
    void mount().then(fn => { cleanupEvents = fn; });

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
    <div className="dd-amadeus-grid" aria-hidden="true" />
    <div className="dd-amadeus-canvas-host" ref={containerRef} />

    {phase !== 'ready' && (
      <div className="dd-amadeus-stage-overlay">
        <div className="dd-amadeus-emblem-ring" data-loading={phase !== 'fallback' ? 'true' : undefined}>
          <span>A</span>
        </div>
        <p className="dd-amadeus-stage-hint">
          {phase === 'fallback'
            ? 'Amadeus 终端待命中（电脑端未检测到 Live2D 模型目录时自动降级展示）'
            : progressText}
        </p>
      </div>
    )}

    {credit && phase === 'ready' && (
      <div className="dd-amadeus-credit">Model: Kurisu04 (@linaqruf_)</div>
    )}
  </div>;
}
