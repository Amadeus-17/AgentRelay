import { useEffect, useRef, useState, type PointerEvent } from 'react';
import { ChoiceSheet } from '../ChoiceSheet';
import { ButlerMascot, useDocumentHidden, type MascotState } from './ButlerMascot';
import {
  type ButlerAvatarId,
  type ComposerPetAvatarId,
  composerPetPixelSize,
  useCompanionSettings,
  useCustomAsset,
  useReducedMotion,
} from './companion-settings';
import './butler.css';

export const OPEN_BUTLER_SETTINGS_EVENT = 'agentrelay-open-butler-settings';

const PET_CHOICES: ReadonlyArray<{ id: ComposerPetAvatarId; label: string; desc: string }> = [
  { id: 'xiao-li', label: '猫娘小璃', desc: '趴在输入框边陪你，随对话状态互动' },
  { id: 'cloud-fox', label: '绒耳灵狐', desc: '暖金狐耳小宠，轻盈陪伴' },
  { id: 'pro-orb', label: '星轨灵核', desc: '极简星盘，专注稳重' },
  { id: 'custom', label: '自定义立绘', desc: '使用你在管家上传的立绘' },
  { id: 'none', label: '暂时不显示', desc: '隐藏输入框上的小宠' },
];

const IDLE_LINES_CUTE = ['在呢喵~', '随时待命~', '长按可换造型'];
const IDLE_LINES_PRO = ['已就绪', '待命中', '长按可调整小宠'];

function toMascotAvatar(petAvatar: ComposerPetAvatarId): ButlerAvatarId {
  if (petAvatar === 'pro-orb') return 'pro-butler';
  if (petAvatar === 'cloud-fox') return 'cloud-fox';
  if (petAvatar === 'custom') return 'custom';
  return 'xiao-li';
}

export function ComposerPet(props: {
  state: 'idle' | 'running' | 'waiting' | 'error';
  hidden?: boolean;
  onOpenButler?: () => void;
}): React.ReactNode {
  const [settings, , patchPet] = useCompanionSettings();
  const portraitUrl = useCustomAsset('portrait');
  const docHidden = useDocumentHidden();
  const reducedMotion = useReducedMotion();
  const { pet } = settings;

  const railRef = useRef<HTMLDivElement>(null);
  const [nowTick, setNowTick] = useState(() => Date.now());
  const [dragPos, setDragPos] = useState<number | null>(null);
  const [reaction, setReaction] = useState<'happy' | 'tickle' | null>(null);
  const [bubble, setBubble] = useState<string>('');
  const [faded, setFaded] = useState(false);
  const [sleepy, setSleepy] = useState(false);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [hearts, setHearts] = useState<number[]>([]);

  const bubbleTimer = useRef<number | undefined>(undefined);
  const reactionTimer = useRef<number | undefined>(undefined);
  const fadeTimer = useRef<number | undefined>(undefined);
  const sleepTimer = useRef<number | undefined>(undefined);
  const longPressTimer = useRef<number | undefined>(undefined);
  const tapTimes = useRef<number[]>([]);
  const lastTickleAt = useRef(0);
  const lineIndex = useRef(0);
  const heartSeq = useRef(1);

  const gesture = useRef<{
    id: number;
    startX: number;
    startY: number;
    dragging: boolean;
    longPressed: boolean;
    latestPos: number;
  } | null>(null);

  const isSnoozed = Boolean(pet.hiddenUntil && pet.hiddenUntil > nowTick);
  const effectiveLowPower = settings.lowPower || reducedMotion || docHidden;
  const paused = effectiveLowPower || Boolean(props.hidden) || isSnoozed;

  // Wake automatically when 1-hour snooze expires
  useEffect(() => {
    if (!pet.hiddenUntil) return;
    const remaining = pet.hiddenUntil - Date.now();
    if (remaining <= 0) {
      setNowTick(Date.now());
      return;
    }
    const timer = window.setTimeout(() => setNowTick(Date.now()), Math.min(remaining + 250, 2_147_483_647));
    return () => window.clearTimeout(timer);
  }, [pet.hiddenUntil]);

  // Clear all timers on unmount
  useEffect(() => {
    return () => {
      if (bubbleTimer.current !== undefined) window.clearTimeout(bubbleTimer.current);
      if (reactionTimer.current !== undefined) window.clearTimeout(reactionTimer.current);
      if (fadeTimer.current !== undefined) window.clearTimeout(fadeTimer.current);
      if (sleepTimer.current !== undefined) window.clearTimeout(sleepTimer.current);
      if (longPressTimer.current !== undefined) window.clearTimeout(longPressTimer.current);
    };
  }, []);

  const scheduleIdleTimers = () => {
    if (fadeTimer.current !== undefined) window.clearTimeout(fadeTimer.current);
    if (sleepTimer.current !== undefined) window.clearTimeout(sleepTimer.current);
    setFaded(false);
    setSleepy(false);
    if (props.state !== 'idle' || props.hidden || isSnoozed || pet.avatar === 'none') return;
    if (pet.fadeIdle) {
      fadeTimer.current = window.setTimeout(() => setFaded(true), 10_000);
    }
    sleepTimer.current = window.setTimeout(() => setSleepy(true), 60_000);
  };

  useEffect(() => {
    scheduleIdleTimers();
    return () => {
      if (fadeTimer.current !== undefined) window.clearTimeout(fadeTimer.current);
      if (sleepTimer.current !== undefined) window.clearTimeout(sleepTimer.current);
    };
  }, [props.state, props.hidden, pet.fadeIdle, pet.avatar, isSnoozed]);

  if ((pet.avatar === 'none' || isSnoozed) && !sheetOpen) {
    return null;
  }

  const showBubble = (text: string) => {
    if (pet.quiet || !text) return;
    if (bubbleTimer.current !== undefined) window.clearTimeout(bubbleTimer.current);
    setBubble(text);
    bubbleTimer.current = window.setTimeout(() => {
      bubbleTimer.current = undefined;
      setBubble('');
    }, 3500);
  };

  const triggerReaction = (kind: 'happy' | 'tickle', ms: number) => {
    if (reactionTimer.current !== undefined) window.clearTimeout(reactionTimer.current);
    setReaction(kind);
    reactionTimer.current = window.setTimeout(() => {
      reactionTimer.current = undefined;
      setReaction(null);
    }, ms);
  };

  const burstHearts = () => {
    if (effectiveLowPower) return;
    const ids = [heartSeq.current++, heartSeq.current++, heartSeq.current++];
    setHearts(prev => [...prev.slice(-4), ...ids]);
    window.setTimeout(() => {
      const set = new Set(ids);
      setHearts(prev => prev.filter(id => !set.has(id)));
    }, 1000);
  };

  const handleTap = () => {
    scheduleIdleTimers();
    const now = Date.now();
    if (now - lastTickleAt.current < 700) {
      triggerReaction('tickle', 1400);
      burstHearts();
      return;
    }
    tapTimes.current = [...tapTimes.current.filter(t => now - t <= 1100), now];
    if (tapTimes.current.length >= 3) {
      tapTimes.current = [];
      lastTickleAt.current = now;
      triggerReaction('tickle', 1400);
      burstHearts();
      showBubble(pet.avatar === 'pro-orb' ? '星轨微颤 ✦' : '痒痒的~ ♥');
      return;
    }
    triggerReaction('happy', 1100);
    if (props.state === 'running') {
      showBubble('运行中…');
    } else if (props.state === 'waiting') {
      showBubble('等你处理');
    } else if (props.state === 'error') {
      showBubble('出错了，看看提示');
    } else {
      const bank = pet.avatar === 'pro-orb' ? IDLE_LINES_PRO : IDLE_LINES_CUTE;
      const line = bank[lineIndex.current % bank.length];
      lineIndex.current++;
      showBubble(line);
    }
  };

  const clearLongPress = () => {
    if (longPressTimer.current !== undefined) {
      window.clearTimeout(longPressTimer.current);
      longPressTimer.current = undefined;
    }
  };

  const onPointerDown = (event: PointerEvent<HTMLButtonElement>) => {
    if (!event.isPrimary || props.hidden) return;
    scheduleIdleTimers();
    event.currentTarget.setPointerCapture(event.pointerId);
    const startPos = pet.position;
    gesture.current = {
      id: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      dragging: false,
      longPressed: false,
      latestPos: startPos,
    };
    clearLongPress();
    longPressTimer.current = window.setTimeout(() => {
      longPressTimer.current = undefined;
      if (gesture.current && !gesture.current.dragging) {
        gesture.current.longPressed = true;
        setSheetOpen(true);
      }
    }, 450);
  };

  const onPointerMove = (event: PointerEvent<HTMLButtonElement>) => {
    const active = gesture.current;
    if (!active || active.id !== event.pointerId || active.longPressed) return;
    const dx = event.clientX - active.startX;
    const dy = event.clientY - active.startY;
    if (!active.dragging) {
      if (Math.hypot(dx, dy) <= 6) return;
      clearLongPress();
      if (Math.abs(dx) < Math.abs(dy) * 0.7) return;
      active.dragging = true;
    }
    const rail = railRef.current;
    if (!rail) return;
    const rect = rail.getBoundingClientRect();
    if (rect.width <= 0) return;
    const clamped = Math.max(0.12, Math.min(0.86, (event.clientX - rect.left) / rect.width));
    active.latestPos = Math.round(clamped * 1000) / 1000;
    setDragPos(active.latestPos);
  };

  const finishGesture = (event: PointerEvent<HTMLButtonElement>, cancelled: boolean) => {
    clearLongPress();
    const active = gesture.current;
    if (!active || active.id !== event.pointerId) return;
    gesture.current = null;
    if (active.dragging) {
      const finalPos = active.latestPos;
      setDragPos(null);
      if (!cancelled) patchPet({ position: finalPos });
      return;
    }
    if (!cancelled && !active.longPressed) {
      handleTap();
    }
  };

  const pos = dragPos ?? pet.position;
  const pxSize = composerPetPixelSize(pet);
  const mascotAvatar = toMascotAvatar(pet.avatar);
  const isCustomPhoto = pet.avatar === 'custom' && Boolean(portraitUrl);
  const isOrb = pet.avatar === 'pro-orb';
  const isChibi = !isOrb && !isCustomPhoto;
  const renderPx = isOrb
    ? Math.round(pxSize * 0.66)
    : isCustomPhoto
      ? Math.round(pxSize * 0.76)
      : pxSize;

  const mascotState: MascotState =
    reaction === 'tickle'
      ? 'shy'
      : reaction === 'happy'
        ? 'happy'
        : props.state === 'error'
          ? 'warn'
          : props.state === 'waiting'
            ? 'listening'
            : props.state === 'running'
              ? 'thinking'
              : sleepy
                ? 'sleepy'
                : 'idle';

  const bubbleAlign = pos < 0.28 ? 'left' : pos > 0.70 ? 'right' : 'center';
  const visualHidden = Boolean(props.hidden) || pet.avatar === 'none' || isSnoozed;

  return (
    <>
      {!visualHidden || props.hidden ? (
        <div
          ref={railRef}
          className="dd-pet-rail"
          data-hidden={visualHidden ? 'true' : undefined}
          aria-hidden={visualHidden ? 'true' : undefined}
        >
          <button
            type="button"
            className="dd-pet-body"
            aria-label="桌面小宠"
            tabIndex={visualHidden ? -1 : 0}
            data-kind={isChibi ? 'chibi' : isOrb ? 'orb' : 'custom'}
            data-state={props.state}
            data-reaction={reaction ?? undefined}
            data-dragging={dragPos !== null ? 'true' : undefined}
            data-faded={faded && !reaction && !bubble && dragPos === null ? 'true' : undefined}
            data-sleepy={sleepy && props.state === 'idle' && !reaction ? 'true' : undefined}
            data-low-power={effectiveLowPower ? 'true' : undefined}
            style={{ left: `${(pos * 100).toFixed(2)}%` }}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={e => finishGesture(e, false)}
            onPointerCancel={e => finishGesture(e, true)}
            onContextMenu={e => {
              e.preventDefault();
              setSheetOpen(true);
            }}
            onKeyDown={e => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                handleTap();
              }
            }}
          >
            {bubble && !visualHidden && (
              <span className="dd-pet-bubble" data-align={bubbleAlign}>
                {bubble}
              </span>
            )}
            <span
              className={isChibi ? 'dd-pet-avatar dd-pet-avatar-chibi' : 'dd-pet-avatar'}
              style={isChibi ? { height: renderPx } : { width: renderPx, height: renderPx }}
              aria-hidden="true"
            >
              <ButlerMascot
                size={renderPx}
                avatar={mascotAvatar}
                portraitUrl={portraitUrl}
                state={mascotState}
                variant={isChibi ? 'chibi' : 'badge'}
                compact={!isChibi && renderPx <= 32}
                paused={paused}
                breathingBlink={settings.motionBreathingBlink && !effectiveLowPower}
              />
            </span>
            {props.state === 'waiting' && <span className="dd-pet-dot" aria-hidden="true" />}
            {props.state === 'running' && !effectiveLowPower && <span className="dd-pet-spark" aria-hidden="true">✦</span>}
            {sleepy && props.state === 'idle' && !reaction && <span className="dd-pet-zzz" aria-hidden="true">z</span>}
            {hearts.length > 0 && (
              <span className="dd-pet-hearts" aria-hidden="true">
                {hearts.map((id, idx) => (
                  <i key={id} className={`dd-pet-heart dd-pet-heart-${idx % 3}`}>♥</i>
                ))}
              </span>
            )}
          </button>
        </div>
      ) : null}

      {sheetOpen && (
        <ChoiceSheet title="桌面小宠" onClose={() => setSheetOpen(false)}>
          <section aria-label="换小宠">
            <h3>换小宠</h3>
            <div className="dd-sheet-group">
              <div className="dd-model-list">
                {PET_CHOICES.map(choice => {
                  const active = pet.avatar === choice.id && !isSnoozed;
                  const choiceChibi = choice.id === 'xiao-li' || choice.id === 'cloud-fox';
                  return (
                    <button
                      type="button"
                      key={choice.id}
                      className="dd-model-option"
                      aria-pressed={active}
                      onClick={() => {
                        patchPet({ avatar: choice.id, hiddenUntil: undefined });
                        setSheetOpen(false);
                      }}
                    >
                      <span className="dd-pet-sheet-row">
                        <span className="dd-pet-sheet-icon" aria-hidden="true">
                          {choice.id === 'none' ? (
                            <span className="dd-pet-sheet-off">∅</span>
                          ) : (
                            <ButlerMascot
                              size={choiceChibi ? 30 : 24}
                              avatar={toMascotAvatar(choice.id)}
                              portraitUrl={portraitUrl}
                              state={active ? 'happy' : 'idle'}
                              variant={choiceChibi ? 'chibi' : 'badge'}
                              compact={!choiceChibi}
                              paused={effectiveLowPower}
                            />
                          )}
                        </span>
                        <span className="dd-option-body">
                          <strong>{choice.label}</strong>
                          <small>{choice.id === 'custom' && !portraitUrl ? '尚未上传立绘，将暂用小璃形象' : choice.desc}</small>
                        </span>
                      </span>
                      {active && <span aria-hidden="true" className="dd-choice-tick">✓</span>}
                    </button>
                  );
                })}
              </div>
            </div>
          </section>
          <section aria-label="快捷操作" className="dd-pet-sheet-actions">
            <button
              type="button"
              className="dd-secondary"
              onClick={() => {
                patchPet({ hiddenUntil: Date.now() + 3600_000 });
                setNowTick(Date.now());
                setSheetOpen(false);
              }}
            >
              藏起来 1 小时
            </button>
            {props.onOpenButler && (
              <button
                type="button"
                className="dd-primary"
                onClick={() => {
                  setSheetOpen(false);
                  if (typeof window !== 'undefined') {
                    window.dispatchEvent(new Event(OPEN_BUTLER_SETTINGS_EVENT));
                  }
                  props.onOpenButler?.();
                }}
              >
                打开管家设置
              </button>
            )}
          </section>
        </ChoiceSheet>
      )}
    </>
  );
}
