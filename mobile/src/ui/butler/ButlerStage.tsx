import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent } from 'react';
import { COMPANION_ART, resolveXiaoLiExpressionKey } from '../../assets/companions';
import { ButlerMascot, type MascotState } from './ButlerMascot';
import {
  type ButlerAvatarId,
  type ButlerCompanionSettings,
  useReducedMotion,
} from './companion-settings';

export type StageExpression = 'idle' | 'happy' | 'shy' | 'thinking' | 'surprised' | 'sleepy' | 'warn';
export type StageAction = 'nod' | 'shake' | 'tilt' | 'hop' | 'wave';

export const STAGE_EXPRESSIONS: ReadonlyArray<{ id: StageExpression; label: string }> = [
  { id: 'idle', label: '平静' },
  { id: 'happy', label: '开心' },
  { id: 'shy', label: '害羞' },
  { id: 'thinking', label: '思考' },
  { id: 'surprised', label: '惊讶' },
  { id: 'sleepy', label: '困倦' },
  { id: 'warn', label: '警示' },
];

export const STAGE_ACTIONS: ReadonlyArray<{ id: StageAction; label: string }> = [
  { id: 'nod', label: '点头' },
  { id: 'shake', label: '摇头' },
  { id: 'tilt', label: '歪头' },
  { id: 'hop', label: '跳跃' },
  { id: 'wave', label: '挥手' },
];

const AMBIENT_MOTES: ReadonlyArray<{ left: string; top: string; size: number; delay: string; dur: string }> = [
  { left: '14%', top: '24%', size: 4, delay: '0s', dur: '7.2s' },
  { left: '84%', top: '18%', size: 3, delay: '1.4s', dur: '8.4s' },
  { left: '24%', top: '56%', size: 3, delay: '2.6s', dur: '6.8s' },
  { left: '78%', top: '48%', size: 5, delay: '0.8s', dur: '9.1s' },
  { left: '66%', top: '28%', size: 3, delay: '3.2s', dur: '7.6s' },
  { left: '34%', top: '16%', size: 4, delay: '4.1s', dur: '8.8s' },
];

type ParticleKind = 'heart' | 'spark' | 'zzz' | 'dizzy';
interface FloatingParticle {
  id: number;
  kind: ParticleKind;
  glyph: string;
  x: number;
  y: number;
}

export interface ButlerStageProps {
  settings: ButlerCompanionSettings;
  avatar: ButlerAvatarId;
  state: MascotState;
  portraitUrl?: string | null;
  backdropUrl?: string | null;
  paused?: boolean;
  variant?: 'welcome' | 'preview';
  previewExpression?: StageExpression | null;
  actionTrigger?: { action: StageAction; seq: number } | null;
  onInteract?: (kind: 'tap' | 'pat' | 'dizzy') => void;
  ariaLabel?: string;
}

function particleGlyph(kind: ParticleKind): string {
  if (kind === 'heart') return '♥';
  if (kind === 'spark') return '✦';
  if (kind === 'zzz') return '💤';
  return '💢';
}

export function ButlerStage({
  settings,
  avatar,
  state,
  portraitUrl,
  backdropUrl,
  paused = false,
  variant = 'welcome',
  previewExpression = null,
  actionTrigger = null,
  onInteract,
  ariaLabel = '互动角色舞台',
}: ButlerStageProps) {
  const reducedMotion = useReducedMotion();
  const effectiveLowPower = settings.lowPower || reducedMotion || paused;
  const allowTouch = settings.touchReactions && !effectiveLowPower;
  const allowGaze = settings.gazeTracking && !effectiveLowPower;
  const allowBreathe = settings.motionBreathingBlink && !effectiveLowPower;

  const stageRef = useRef<HTMLDivElement>(null);
  const [gaze, setGaze] = useState({ x: 0, y: 0 });
  const [localMood, setLocalMood] = useState<MascotState | null>(null);
  const [activeAction, setActiveAction] = useState<{ name: StageAction; seq: number } | null>(null);
  const [sleepyIdle, setSleepyIdle] = useState(false);
  const [particles, setParticles] = useState<FloatingParticle[]>([]);

  const moodTimer = useRef<number | undefined>(undefined);
  const gazeResetTimer = useRef<number | undefined>(undefined);
  const idleTimer = useRef<number | undefined>(undefined);
  const actionTimer = useRef<number | undefined>(undefined);
  const tapTimes = useRef<number[]>([]);
  const lastDizzyAt = useRef(0);
  const tapCount = useRef(0);
  const lastPatAt = useRef(0);
  const particleSeq = useRef(1);
  const actionSeq = useRef(1);

  const pointer = useRef<{
    id: number;
    startX: number;
    startY: number;
    lastX: number;
    lastY: number;
    totalMove: number;
    patDist: number;
    patted: boolean;
  } | null>(null);

  const spawnParticles = (kind: ParticleKind, count = 2) => {
    if (effectiveLowPower) return;
    const batch: FloatingParticle[] = [];
    for (let i = 0; i < count; i++) {
      const id = particleSeq.current++;
      const spreadX = 34 + ((id * 19 + i * 23) % 34);
      const spreadY = 18 + ((id * 11 + i * 13) % 22);
      batch.push({ id, kind, glyph: particleGlyph(kind), x: spreadX, y: spreadY });
    }
    setParticles(prev => [...prev.slice(-6), ...batch]);
    window.setTimeout(() => {
      const ids = new Set(batch.map(p => p.id));
      setParticles(prev => prev.filter(p => !ids.has(p.id)));
    }, 1150);
  };

  const triggerMood = (mood: MascotState, ms = 2100) => {
    if (moodTimer.current !== undefined) window.clearTimeout(moodTimer.current);
    setLocalMood(mood);
    moodTimer.current = window.setTimeout(() => {
      moodTimer.current = undefined;
      setLocalMood(null);
    }, ms);
  };

  const triggerAction = (action: StageAction) => {
    if (effectiveLowPower) return;
    const seq = actionSeq.current++;
    if (actionTimer.current !== undefined) window.clearTimeout(actionTimer.current);
    setActiveAction({ name: action, seq });
    actionTimer.current = window.setTimeout(() => {
      actionTimer.current = undefined;
      setActiveAction(null);
    }, 760);
  };

  const resetIdleWatch = () => {
    setSleepyIdle(false);
    if (idleTimer.current !== undefined) window.clearTimeout(idleTimer.current);
    if (paused || state !== 'idle') return;
    idleTimer.current = window.setTimeout(() => {
      setSleepyIdle(true);
    }, 60_000);
  };

  // Cleanup timers on unmount
  useEffect(() => {
    return () => {
      if (moodTimer.current !== undefined) window.clearTimeout(moodTimer.current);
      if (gazeResetTimer.current !== undefined) window.clearTimeout(gazeResetTimer.current);
      if (idleTimer.current !== undefined) window.clearTimeout(idleTimer.current);
      if (actionTimer.current !== undefined) window.clearTimeout(actionTimer.current);
    };
  }, []);

  // 60s idle sleep watcher
  useEffect(() => {
    resetIdleWatch();
    return () => {
      if (idleTimer.current !== undefined) window.clearTimeout(idleTimer.current);
    };
  }, [paused, state]);

  // Reset gaze immediately if disabled
  useEffect(() => {
    if (!allowGaze) setGaze({ x: 0, y: 0 });
  }, [allowGaze]);

  // External action trigger from settings test strip
  useEffect(() => {
    if (!actionTrigger) return;
    resetIdleWatch();
    triggerAction(actionTrigger.action);
    if (actionTrigger.action === 'hop' || actionTrigger.action === 'wave') {
      spawnParticles('spark', 2);
    } else if (actionTrigger.action === 'shake') {
      spawnParticles('dizzy', 1);
    }
  }, [actionTrigger?.seq]);

  // Spawn matching cue when settings expression chip is clicked
  useEffect(() => {
    if (!previewExpression) return;
    resetIdleWatch();
    if (previewExpression === 'shy') spawnParticles('heart', 2);
    else if (previewExpression === 'happy' || previewExpression === 'surprised') spawnParticles('spark', 2);
    else if (previewExpression === 'sleepy') spawnParticles('zzz', 1);
    else if (previewExpression === 'warn') spawnParticles('dizzy', 1);
  }, [previewExpression]);

  const scheduleGazeCenter = () => {
    if (gazeResetTimer.current !== undefined) window.clearTimeout(gazeResetTimer.current);
    gazeResetTimer.current = window.setTimeout(() => {
      gazeResetTimer.current = undefined;
      setGaze({ x: 0, y: 0 });
    }, 700);
  };

  const updateGazeFromPoint = (clientX: number, clientY: number) => {
    if (!allowGaze || !stageRef.current) return;
    if (gazeResetTimer.current !== undefined) {
      window.clearTimeout(gazeResetTimer.current);
      gazeResetTimer.current = undefined;
    }
    const rect = stageRef.current.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const nx = ((clientX - rect.left) / rect.width) * 2 - 1;
    const ny = ((clientY - rect.top) / rect.height) * 2 - 1;
    setGaze({
      x: Math.max(-1, Math.min(1, nx)),
      y: Math.max(-1, Math.min(1, ny)),
    });
  };

  const performTap = (clientY?: number) => {
    resetIdleWatch();
    if (!allowTouch) {
      onInteract?.('tap');
      return;
    }
    const now = Date.now();
    if (now - lastDizzyAt.current < 700) {
      triggerMood('dizzy', 2200);
      spawnParticles('dizzy', 1);
      return;
    }
    tapTimes.current = [...tapTimes.current.filter(t => now - t <= 1100), now];
    if (tapTimes.current.length >= 3) {
      tapTimes.current = [];
      lastDizzyAt.current = now;
      triggerMood('dizzy', 2200);
      triggerAction('shake');
      spawnParticles('dizzy', 2);
      onInteract?.('dizzy');
      return;
    }
    let relY = 0.4;
    if (clientY !== undefined && stageRef.current) {
      const rect = stageRef.current.getBoundingClientRect();
      relY = (clientY - rect.top) / Math.max(1, rect.height);
    }
    const idx = tapCount.current++;
    if (relY < 0.24) {
      // Gentle tap right on top of the ears/crown triggers a quick shy blush!
      triggerMood('shy', 2100);
      triggerAction('tilt');
      spawnParticles('heart', 2);
      onInteract?.('pat');
      return;
    }
    triggerMood('happy', 2000);
    triggerAction(idx % 2 === 0 ? 'hop' : 'nod');
    spawnParticles('spark', 2);
    onInteract?.('tap');
  };

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (!event.isPrimary) return;
    resetIdleWatch();
    pointer.current = {
      id: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      lastX: event.clientX,
      lastY: event.clientY,
      totalMove: 0,
      patDist: 0,
      patted: false,
    };
    updateGazeFromPoint(event.clientX, event.clientY);
  };

  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (!event.isPrimary) return;
    const active = pointer.current;
    if (!active || active.id !== event.pointerId) {
      if (event.pointerType === 'mouse' && allowGaze) {
        updateGazeFromPoint(event.clientX, event.clientY);
      }
      return;
    }
    updateGazeFromPoint(event.clientX, event.clientY);
    const dx = event.clientX - active.lastX;
    const dy = event.clientY - active.lastY;
    active.lastX = event.clientX;
    active.lastY = event.clientY;
    active.totalMove += Math.hypot(dx, dy);

    if (allowTouch && stageRef.current) {
      const rect = stageRef.current.getBoundingClientRect();
      const relY = (event.clientY - rect.top) / Math.max(1, rect.height);
      if (relY <= 0.52 && Math.abs(dx) >= Math.abs(dy) * 0.72) {
        active.patDist += Math.abs(dx);
        const now = Date.now();
        if (active.patDist >= 26 && now - lastPatAt.current > 680) {
          lastPatAt.current = now;
          active.patted = true;
          active.patDist = 0;
          triggerMood('shy', 2400);
          triggerAction('tilt');
          spawnParticles('heart', 3);
          onInteract?.('pat');
        }
      }
    }
  };

  const finishPointer = (event: PointerEvent<HTMLDivElement>, cancelled: boolean) => {
    const active = pointer.current;
    if (!active || active.id !== event.pointerId) return;
    pointer.current = null;
    if (allowGaze) scheduleGazeCenter();
    if (!cancelled && !active.patted && active.totalMove < 10) {
      performTap(event.clientY);
    }
  };

  const onPointerLeave = () => {
    if (!pointer.current && allowGaze) scheduleGazeCenter();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      performTap();
    }
  };

  const effectiveMood: MascotState =
    previewExpression ??
    localMood ??
    (sleepyIdle && state === 'idle' ? 'sleepy' : state);

  const isCustomPhoto = avatar === 'custom' && Boolean(portraitUrl);
  const isPro = avatar === 'pro-butler';
  const isCloudFox = avatar === 'cloud-fox';
  const isXiaoLi = !isCustomPhoto && !isPro && !isCloudFox;
  const xiaoLiExpr = effectiveMood === 'dizzy' ? 'shy' : resolveXiaoLiExpressionKey(effectiveMood);

  const tiltY = allowGaze ? Number((gaze.x * 6.5).toFixed(2)) : 0;
  const tiltX = allowGaze ? Number((-gaze.y * 5.5).toFixed(2)) : 0;
  const shiftX = allowGaze ? Number((gaze.x * 6).toFixed(1)) : 0;
  const shiftY = allowGaze ? Number((gaze.y * 4).toFixed(1)) : 0;
  const specX = Math.round(50 + gaze.x * 28);
  const specY = Math.round(35 + gaze.y * 24);

  const frameStyle = {
    transform: `translate3d(${settings.offsetX}%, ${settings.offsetY}%, 0) scale(${settings.scale})`,
  } as CSSProperties;

  const tiltStyle = {
    '--bl-tilt-x': `${tiltX}deg`,
    '--bl-tilt-y': `${tiltY}deg`,
    '--bl-shift-x': `${shiftX}px`,
    '--bl-shift-y': `${shiftY}px`,
    '--bl-spec-x': `${specX}%`,
    '--bl-spec-y': `${specY}%`,
  } as CSSProperties;

  return (
    <div
      ref={stageRef}
      role="button"
      tabIndex={0}
      aria-label={ariaLabel}
      className={'bl-stage' + (variant === 'preview' ? ' bl-stage-preview' : ' bl-stage-welcome')}
      data-mood={effectiveMood}
      data-persona={isXiaoLi ? 'xiao-li' : isCloudFox ? 'cloud-fox' : isPro ? 'pro' : 'custom'}
      data-backdrop={settings.backdrop}
      data-scene={settings.backdrop === 'scene' ? settings.scene : undefined}
      data-low-power={effectiveLowPower ? 'true' : undefined}
      data-breathe={allowBreathe ? 'true' : 'false'}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={e => finishPointer(e, false)}
      onPointerCancel={e => finishPointer(e, true)}
      onPointerLeave={onPointerLeave}
      onKeyDown={onKeyDown}
    >
      {/* Atmospheric room backdrop & subtle glow */}
      <div className="bl-stage-bg" aria-hidden="true">
        {settings.backdrop === 'image' && backdropUrl && (
          <>
            <img
              src={backdropUrl}
              alt=""
              className="bl-stage-bg-img"
              style={{ filter: `blur(${Math.round(settings.backdropBlur * 0.6)}px)` }}
              draggable={false}
            />
            <span className="bl-stage-bg-veil" style={{ opacity: settings.backdropDim }} />
          </>
        )}
        <span className="bl-stage-room-glow" />
        {!effectiveLowPower && (
          <span className="bl-stage-motes">
            {AMBIENT_MOTES.map((m, idx) => (
              <i
                key={idx}
                className="bl-stage-mote"
                style={{
                  left: m.left,
                  top: m.top,
                  width: m.size,
                  height: m.size,
                  animationDelay: m.delay,
                  animationDuration: m.dur,
                }}
              />
            ))}
          </span>
        )}
      </div>

      {/* Framing transform container */}
      <div className="bl-stage-frame" style={frameStyle}>
        <div
          key={activeAction ? `${activeAction.name}-${activeAction.seq}` : 'rest'}
          className={'bl-stage-rig' + (activeAction ? ` bl-act-${activeAction.name}` : '')}
          style={tiltStyle}
        >
          <span className="bl-stage-aura" aria-hidden="true" />
          {isCustomPhoto ? (
            <div className="bl-stage-portrait" data-mood={effectiveMood}>
              <img
                src={portraitUrl!}
                alt=""
                aria-hidden="true"
                className="bl-stage-portrait-img"
                draggable={false}
              />
              <span className="bl-stage-specular" aria-hidden="true" />
            </div>
          ) : isPro ? (
            <div className="bl-stage-svg-wrap">
              <ButlerMascot
                size={variant === 'preview' ? 120 : 152}
                avatar="pro-butler"
                state={effectiveMood}
                paused={effectiveLowPower}
                breathingBlink={allowBreathe}
                gaze={allowGaze ? gaze : undefined}
              />
            </div>
          ) : isXiaoLi ? (
            <div className="bl-stage-figure" data-expr={xiaoLiExpr} data-mood={effectiveMood}>
              <img
                src={COMPANION_ART.xiaoLi.idle}
                alt=""
                aria-hidden="true"
                className="bl-stage-figure-img bl-expr-layer"
                data-active={xiaoLiExpr === 'idle' ? 'true' : 'false'}
                decoding="async"
                draggable={false}
              />
              <img
                src={COMPANION_ART.xiaoLi.happy}
                alt=""
                aria-hidden="true"
                className="bl-stage-figure-img bl-expr-layer bl-expr-overlay"
                data-active={xiaoLiExpr === 'happy' ? 'true' : 'false'}
                decoding="async"
                draggable={false}
              />
              <img
                src={COMPANION_ART.xiaoLi.shy}
                alt=""
                aria-hidden="true"
                className="bl-stage-figure-img bl-expr-layer bl-expr-overlay"
                data-active={xiaoLiExpr === 'shy' ? 'true' : 'false'}
                decoding="async"
                draggable={false}
              />
            </div>
          ) : (
            <div className="bl-stage-figure" data-expr="idle" data-mood={effectiveMood}>
              <img
                src={COMPANION_ART.cloudFox.idle}
                alt=""
                aria-hidden="true"
                className="bl-stage-figure-img"
                decoding="async"
                draggable={false}
              />
            </div>
          )}
        </div>
      </div>

      {/* Soft atmospheric horizon mist blending the lower rim */}
      <span className="bl-stage-horizon" aria-hidden="true" />

      {/* Ambient sleepy cue when idling 60s */}
      {(effectiveMood === 'sleepy' || effectiveMood === 'offline') && !effectiveLowPower && (
        <span className="bl-stage-zzz" aria-hidden="true">💤</span>
      )}

      {/* Floating reaction marks */}
      {particles.length > 0 && (
        <span className="bl-stage-particles" aria-hidden="true">
          {particles.map(item => (
            <span
              key={item.id}
              className={`bl-stage-particle bl-particle-${item.kind}`}
              style={{ left: `${item.x}%`, top: `${item.y}%` }}
            >
              {item.glyph}
            </span>
          ))}
        </span>
      )}
    </div>
  );
}
