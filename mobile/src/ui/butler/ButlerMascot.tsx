import { useEffect, useId, useState, type CSSProperties } from 'react';
import { COMPANION_ART, COMPANION_SKINS, resolveCompanionPortrait } from '../../assets/companions';
import { BUTLER_ROLES, isProStyle, type ButlerAvatarId } from './companion-settings';

export { BUTLER_ROLES, isProStyle };

export type MascotState =
  | 'idle'
  | 'listening'
  | 'thinking'
  | 'speaking'
  | 'drafting'
  | 'offline'
  | 'warn'
  | 'happy'
  | 'shy'
  | 'surprised'
  | 'sleepy'
  | 'dizzy';

export const BUTLER_STYLE_EVENT = 'agentrelay-butler-style';

export function readButlerStyle(): string {
  try {
    return localStorage.getItem('butler.style') || BUTLER_ROLES[0];
  } catch {
    return BUTLER_ROLES[0];
  }
}

export function saveButlerStyle(next: string): void {
  try {
    localStorage.setItem('butler.style', next);
  } catch {
    /* ignore storage write errors */
  }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(BUTLER_STYLE_EVENT, { detail: next }));
  }
}

export function useButlerStyle(): [string, (next: string) => void] {
  const [style, setStyleState] = useState<string>(readButlerStyle);

  useEffect(() => {
    function onCustom(event: Event) {
      const detail = (event as CustomEvent<string>).detail;
      setStyleState(typeof detail === 'string' && detail.length > 0 ? detail : readButlerStyle());
    }
    function onStorage(event: StorageEvent) {
      if (event.key === 'butler.style') setStyleState(readButlerStyle());
    }
    window.addEventListener(BUTLER_STYLE_EVENT, onCustom);
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener(BUTLER_STYLE_EVENT, onCustom);
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  function update(next: string) {
    setStyleState(next);
    saveButlerStyle(next);
  }

  return [style, update];
}

export function useDocumentHidden(): boolean {
  const [hidden, setHidden] = useState(() => (typeof document !== 'undefined' ? document.hidden : false));
  useEffect(() => {
    const sync = () => setHidden(document.hidden);
    document.addEventListener('visibilitychange', sync);
    return () => document.removeEventListener('visibilitychange', sync);
  }, []);
  return hidden;
}

export interface ButlerMascotProps {
  size?: number;
  pro?: boolean;
  avatar?: ButlerAvatarId;
  portraitUrl?: string | null;
  state?: MascotState;
  compact?: boolean;
  paused?: boolean;
  breathingBlink?: boolean;
  gaze?: { x: number; y: number };
  variant?: 'badge' | 'chibi';
  className?: string;
}

/**
 * AgentRelay 0.7.0 Companion Renderer:
 * - xiao-li (猫娘小璃) & cloud-fox (绒耳灵狐): original studio cel-shaded transparent WebPs
 *   (full perched chibi when variant="chibi"; crisp circular-framed face/portrait when variant="badge")
 * - pro-butler (星轨管家): sleek geometric astrolabe SVG + orbital prism core
 * - custom: circular framed user portrait badge when portraitUrl is supplied
 */
export function ButlerMascot({
  size = 44,
  pro = false,
  avatar,
  portraitUrl,
  state = 'idle',
  compact = false,
  paused = false,
  breathingBlink = true,
  gaze,
  variant = 'badge',
  className = '',
}: ButlerMascotProps) {
  const uid = useId();
  const starGrad = `${uid}-s`;

  const resolvedAvatar: ButlerAvatarId = avatar ?? (pro ? 'pro-butler' : 'xiao-li');
  const gx = gaze ? Math.max(-1, Math.min(1, gaze.x)) : 0;
  const gy = gaze ? Math.max(-1, Math.min(1, gaze.y)) : 0;

  const shyEyes = state === 'shy';
  const sleepyEyes = state === 'offline' || state === 'sleepy';
  const surprisedEyes = state === 'surprised';
  const showSparkle = state === 'drafting' || state === 'happy' || state === 'speaking' || state === 'surprised';
  const showHeart = state === 'shy' && !compact;
  const showZzz = (state === 'offline' || state === 'sleepy') && !compact;

  const pupilShiftX = (gx * 1.45).toFixed(2);
  const pupilShiftY = (gy * 1.15).toFixed(2);
  const headShiftX = (gx * 0.9).toFixed(2);
  const headShiftY = (gy * 0.7).toFixed(2);
  const gazeStyle = {
    width: size,
    height: size,
    '--bl-gaze-x': `${pupilShiftX}px`,
    '--bl-gaze-y': `${pupilShiftY}px`,
    '--bl-head-x': `${headShiftX}px`,
    '--bl-head-y': `${headShiftY}px`,
  } as CSSProperties;

  if (resolvedAvatar === 'custom' && portraitUrl) {
    return (
      <span
        className={'bl-mascot bl-mascot-custom' + (className ? ' ' + className : '')}
        data-persona="custom"
        data-state={state}
        data-compact={compact ? 'true' : undefined}
        data-paused={paused ? 'true' : undefined}
        data-no-breathe={!breathingBlink ? 'true' : undefined}
        style={gazeStyle}
      >
        <img
          src={portraitUrl}
          alt=""
          aria-hidden="true"
          className="bl-mascot-photo"
          draggable={false}
        />
      </span>
    );
  }

  const personaKey = resolvedAvatar === 'pro-butler'
    ? 'pro'
    : resolvedAvatar === 'cloud-fox'
      ? 'fox'
      : resolvedAvatar === 'da-fei-yu'
        ? 'fish'
        : 'cat';

  // Illustrated studio WebP rendering for Xiao Li, Da Fei Yu & Cloud Fox
  if (personaKey === 'cat' || personaKey === 'fox' || personaKey === 'fish') {
    if (variant === 'chibi') {
      const chibiSrc = COMPANION_SKINS[resolvedAvatar].chibiSrc ?? COMPANION_ART.xiaoLi.chibi;
      const chibiStyle = {
        height: size,
        '--bl-gaze-x': `${pupilShiftX}px`,
        '--bl-gaze-y': `${pupilShiftY}px`,
        '--bl-head-x': `${headShiftX}px`,
        '--bl-head-y': `${headShiftY}px`,
      } as CSSProperties;
      return (
        <span
          className={'bl-mascot bl-mascot-chibi' + (className ? ' ' + className : '')}
          data-persona={personaKey}
          data-state={state}
          data-compact={compact ? 'true' : undefined}
          data-paused={paused ? 'true' : undefined}
          data-no-breathe={!breathingBlink ? 'true' : undefined}
          style={chibiStyle}
        >
          <img
            src={chibiSrc}
            alt=""
            aria-hidden="true"
            className="bl-mascot-chibi-img"
            decoding="async"
            draggable={false}
          />
        </span>
      );
    }

    // Circular badge / avatar mode:
    // - Da Fei Yu: centered round crowned fish portrait with live idle/happy swap
    // - Xiao Li & Cloud Fox: small avatars use chibi face zoom; larger badges use half-body portrait
    const useChibiFace = personaKey !== 'fish' && (compact || size <= 40);
    const badgeSrc = personaKey === 'fish'
      ? resolveCompanionPortrait('da-fei-yu', state)
      : personaKey === 'fox'
        ? (useChibiFace ? COMPANION_ART.cloudFox.chibi : COMPANION_ART.cloudFox.idle)
        : (useChibiFace ? COMPANION_ART.xiaoLi.chibi : resolveCompanionPortrait('xiao-li', state));
    const badgeImgClass = personaKey === 'fish'
      ? 'bl-mascot-art-img bl-mascot-art-fish'
      : useChibiFace
        ? 'bl-mascot-art-img bl-mascot-art-chibi'
        : 'bl-mascot-art-img bl-mascot-art-portrait';

    return (
      <span
        className={'bl-mascot bl-mascot-art' + (className ? ' ' + className : '')}
        data-persona={personaKey}
        data-state={state}
        data-compact={compact ? 'true' : undefined}
        data-paused={paused ? 'true' : undefined}
        data-no-breathe={!breathingBlink ? 'true' : undefined}
        style={gazeStyle}
      >
        <img
          src={badgeSrc}
          alt=""
          aria-hidden="true"
          className={badgeImgClass}
          decoding="async"
          draggable={false}
        />
      </span>
    );
  }

  // Geometric Astrolabe SVG for pro-butler (星轨管家)
  return (
    <span
      className={'bl-mascot' + (className ? ' ' + className : '')}
      data-persona="pro"
      data-state={state}
      data-compact={compact ? 'true' : undefined}
      data-paused={paused ? 'true' : undefined}
      data-no-breathe={!breathingBlink ? 'true' : undefined}
      style={gazeStyle}
    >
      <svg viewBox="0 0 48 48" width={size} height={size} fill="none" aria-hidden="true" focusable="false">
        <defs>
          <linearGradient id={starGrad} x1="10" y1="8" x2="38" y2="40" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="var(--bl-m-pro-1, #efeaff)" />
            <stop offset="52%" stopColor="var(--bl-m-pro-2, #beb1e6)" />
            <stop offset="100%" stopColor="var(--bl-m-pro-3, #93b1ed)" />
          </linearGradient>
        </defs>
        <g className="bl-m-outer-arc">
          <path d="M24 6.5A17.5 17.5 0 0 1 40.2 17.4" stroke="var(--bl-m-ring, currentColor)" strokeWidth="1.5" strokeLinecap="round" opacity=".82" />
          <path d="M24 41.5A17.5 17.5 0 0 1 7.8 30.6" stroke="var(--bl-m-ring, currentColor)" strokeWidth="1.5" strokeLinecap="round" opacity=".82" />
          <path d="M40.6 29.8A17.5 17.5 0 0 1 29.6 40.6" stroke="var(--bl-m-ring-2, currentColor)" strokeWidth="1.2" strokeLinecap="round" opacity=".52" />
          <path d="M7.4 18.2A17.5 17.5 0 0 1 18.4 7.4" stroke="var(--bl-m-ring-2, currentColor)" strokeWidth="1.2" strokeLinecap="round" opacity=".52" />
          <path d="M24 4.2V7.4M24 40.6V43.8M4.2 24H7.4M40.6 24H43.8" stroke="var(--bl-m-ring, currentColor)" strokeWidth="1.4" strokeLinecap="round" opacity=".58" />
        </g>
        <g className="bl-m-inner-ring">
          <circle cx="24" cy="24" r="12.2" stroke="var(--bl-m-ring-2, currentColor)" strokeWidth="1.15" strokeDasharray="3.5 4.2" opacity=".58" />
          <circle cx="36.2" cy="24" r="1.9" fill="var(--bl-m-pro-3, #93b1ed)" />
          <circle cx="11.8" cy="24" r="1.4" fill="var(--bl-m-pro-2, #beb1e6)" opacity=".92" />
          <circle cx="24" cy="11.8" r="1.1" fill="var(--bl-m-pro-1, #efeaff)" opacity=".85" />
        </g>
        <g className="bl-m-gaze-layer">
          <g className="bl-m-core">
            <path d="M24 11.2 27.2 20.8 36.8 24 27.2 27.2 24 36.8 20.8 27.2 11.2 24 20.8 20.8Z" fill={`url(#${starGrad})`} />
            <path d="M24 18.0 26.5 24 24 30.0 21.5 24Z" fill="#ffffff" opacity={shyEyes || surprisedEyes ? '.58' : '.36'} />
            <circle cx="24" cy="24" r={surprisedEyes ? '2.4' : sleepyEyes ? '1.2' : '1.75'} fill="var(--bl-m-ink, #1f1735)" opacity=".52" />
          </g>
        </g>
        {showSparkle && (
          <g className="bl-m-sparkle">
            <path d="M38.8 7.5 39.7 10.2 42.4 11.1 39.7 12.0 38.8 14.7 37.9 12.0 35.2 11.1 37.9 10.2Z" fill="var(--bl-m-spark, #e2def1)" />
          </g>
        )}
        {showHeart && (
          <g className="bl-m-heart">
            <path d="M38.5 13.8c-1.8-1.4-3.1-2.6-3.1-4.1 0-1.1.8-1.9 1.8-1.9.6 0 1.1.3 1.3.8.2-.5.7-.8 1.3-.8 1 0 1.8.8 1.8 1.9 0 1.5-1.3 2.7-3.1 4.1Z" fill="var(--bl-m-blush, #f5a3cb)" />
          </g>
        )}
        {showZzz && (
          <g className="bl-m-zzz">
            <path d="M35.8 10.8H40.4L35.8 15.6H40.4" stroke="var(--bl-m-spark, currentColor)" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
          </g>
        )}
      </svg>
    </span>
  );
}

export interface CompanionOrbProps {
  size?: number;
  pro?: boolean;
  avatar?: ButlerAvatarId;
  portraitUrl?: string | null;
  state: MascotState;
  paused?: boolean;
  breathingBlink?: boolean;
  interactive?: boolean;
  onClick?: () => void;
  ariaLabel?: string;
}

/**
 * Living Orb wrapper combining glass sheen rim + state-reactive sonar/orbit/pulse rings
 * around ButlerMascot. All motion is strictly GPU transform/opacity and honors reduced motion.
 */
export function CompanionOrb({
  size = 76,
  pro = false,
  avatar,
  portraitUrl,
  state,
  paused = false,
  breathingBlink = true,
  interactive = false,
  onClick,
  ariaLabel,
}: CompanionOrbProps) {
  const resolvedAvatar: ButlerAvatarId = avatar ?? (pro ? 'pro-butler' : 'xiao-li');
  const isIllustrated = resolvedAvatar !== 'pro-butler';
  const mascotSize = Math.round(size * (isIllustrated ? 0.90 : 0.68));
  const inner = (
    <>
      <span className="bl-orb-ring bl-orb-ring-a" aria-hidden="true" />
      <span className="bl-orb-ring bl-orb-ring-b" aria-hidden="true" />
      <span className="bl-orb-sweep" aria-hidden="true" />
      <span className="bl-orb-core" aria-hidden="true">
        <ButlerMascot
          size={mascotSize}
          pro={pro}
          avatar={avatar}
          portraitUrl={portraitUrl}
          state={state}
          paused={paused}
          breathingBlink={breathingBlink}
        />
      </span>
    </>
  );

  if (interactive) {
    return (
      <button
        type="button"
        className="bl-hero-badge bl-orb bl-orb-btn"
        data-state={state}
        data-paused={paused ? 'true' : undefined}
        style={{ width: size, height: size }}
        aria-label={ariaLabel}
        onClick={onClick}
      >
        {inner}
      </button>
    );
  }

  return (
    <div
      className="bl-hero-badge bl-orb"
      data-state={state}
      data-paused={paused ? 'true' : undefined}
      style={{ width: size, height: size }}
    >
      {inner}
    </div>
  );
}
