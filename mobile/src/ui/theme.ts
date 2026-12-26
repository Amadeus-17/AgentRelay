import { Capacitor, registerPlugin } from '@capacitor/core';
import { useSyncExternalStore } from 'react';

const systemAppearance = registerPlugin<{
  setAppearance(opts: { light: boolean; statusBarColor: string; navigationBarColor: string }): Promise<void>;
}>('SystemAppearance');

export type ThemeMode = 'dark' | 'light' | 'system';
export type AccentPreset = 'mist' | 'dusk' | 'teal' | 'turquoise' | 'amber' | 'graphite' | 'custom';
export type IconStyle = 'duotone' | 'geometric' | 'glassy';

type StaticPreset = Exclude<AccentPreset, 'custom'>;

const THEME_KEY = 'agentrelay:theme';
const ACCENT_KEY = 'agentrelay:accent';
const ICON_STYLE_KEY = 'agentrelay:iconStyle';
const CUSTOM_HUE_KEY = 'agentrelay:customHue';
const CUSTOM_CHROMA_KEY = 'agentrelay:customChroma';

const DEFAULT_CUSTOM_HUE = 225;
const DEFAULT_CUSTOM_CHROMA = 0.11;

const VALID_MODES: readonly ThemeMode[] = ['dark', 'light', 'system'];
const VALID_ACCENTS: readonly AccentPreset[] = ['mist', 'dusk', 'teal', 'turquoise', 'amber', 'graphite', 'custom'];
const VALID_ICON_STYLES: readonly IconStyle[] = ['duotone', 'geometric', 'glassy'];

const THEME_COLORS: Record<'dark' | 'light', Record<StaticPreset, string>> = {
  dark: {
    mist: '#1e222a',
    dusk: '#222129',
    teal: '#1b2427',
    turquoise: '#1a2423',
    amber: '#26211c',
    graphite: '#212224',
  },
  light: {
    mist: '#ebf1fe',
    dusk: '#f1effb',
    teal: '#e7f4f9',
    turquoise: '#e7f4f2',
    amber: '#f7f0e8',
    graphite: '#f0f1f4',
  },
};

const NAV_COLORS: Record<'dark' | 'light', Record<StaticPreset, string>> = {
  dark: {
    mist: '#1a1c22',
    dusk: '#1d1c20',
    teal: '#181d20',
    turquoise: '#161d1c',
    amber: '#1f1c18',
    graphite: '#1c1c1d',
  },
  light: {
    mist: '#f5f8fd',
    dusk: '#f8f7fc',
    teal: '#f3f9fb',
    turquoise: '#f3f9f8',
    amber: '#faf7f4',
    graphite: '#f7f8f9',
  },
};

const CUSTOM_CSS_VARS = [
  '--accent',
  '--accent-rgb',
  '--accent-2',
  '--on-accent',
  '--accent-container',
  '--on-accent-container',
  '--user-bubble',
  '--bg-top',
  '--bg-bottom',
  '--bg',
  '--glow-primary',
  '--glow-secondary',
] as const;

type Rgb = readonly [number, number, number];

function oklchToLinearRgb(L: number, C: number, hRad: number): Rgb {
  const a = C * Math.cos(hRad);
  const b = C * Math.sin(hRad);
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = L - 0.0894841775 * a - 1.2914855480 * b;
  const l = l_ * l_ * l_;
  const m = m_ * m_ * m_;
  const s = s_ * s_ * s_;
  return [
    +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s,
  ];
}

function inGamut(rgb: Rgb): boolean {
  return rgb[0] >= -1e-4 && rgb[0] <= 1.0001
    && rgb[1] >= -1e-4 && rgb[1] <= 1.0001
    && rgb[2] >= -1e-4 && rgb[2] <= 1.0001;
}

function linearToByte(u: number): number {
  const c = Math.max(0, Math.min(1, u));
  const gamma = c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
  return Math.round(Math.max(0, Math.min(1, gamma)) * 255);
}

function oklchToRgb(L: number, C: number, hueDeg: number): Rgb {
  const hRad = ((hueDeg % 360) + 360) % 360 * (Math.PI / 180);
  let lin = oklchToLinearRgb(L, C, hRad);
  if (!inGamut(lin)) {
    let lo = 0;
    let hi = C;
    for (let i = 0; i < 10; i++) {
      const mid = (lo + hi) * 0.5;
      const probe = oklchToLinearRgb(L, mid, hRad);
      if (inGamut(probe)) lo = mid;
      else hi = mid;
    }
    lin = oklchToLinearRgb(L, lo, hRad);
  }
  return [linearToByte(lin[0]), linearToByte(lin[1]), linearToByte(lin[2])];
}

function rgbToHex(rgb: Rgb): string {
  return '#' + rgb.map(v => v.toString(16).padStart(2, '0')).join('');
}

function relLuminance(rgb: Rgb): number {
  const lin = rgb.map(v => {
    const s = v / 255;
    return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
}

function contrastRatio(a: Rgb, b: Rgb): number {
  const l1 = relLuminance(a);
  const l2 = relLuminance(b);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

type DerivedCustomPalette = {
  vars: Record<(typeof CUSTOM_CSS_VARS)[number], string>;
  bgTop: string;
  bgBottom: string;
  accentHex: string;
};

function deriveCustomPalette(resolved: 'dark' | 'light', hue: number, chroma: number): DerivedCustomPalette {
  const h = ((hue % 360) + 360) % 360;
  const c = Math.max(0.02, Math.min(0.16, chroma));
  const h2 = (h + 34) % 360;

  if (resolved === 'dark') {
    const surfaceRef: Rgb = [53, 57, 66];
    let accentL = 0.77;
    let accentRgb = oklchToRgb(accentL, c, h);
    while (contrastRatio(accentRgb, surfaceRef) < 5.0 && accentL < 0.88) {
      accentL += 0.015;
      accentRgb = oklchToRgb(accentL, c, h);
    }
    let onAccentL = 0.20;
    let onAccentRgb = oklchToRgb(onAccentL, Math.min(c * 0.35, 0.045), h);
    while (contrastRatio(accentRgb, onAccentRgb) < 7.0 && onAccentL > 0.10) {
      onAccentL -= 0.02;
      onAccentRgb = oklchToRgb(onAccentL, Math.min(c * 0.3, 0.035), h);
    }
    const accent2Rgb = oklchToRgb(Math.max(0.60, accentL - 0.06), c, h);
    const containerRgb = oklchToRgb(0.35, Math.min(c * 0.65, 0.075), h);
    const onContainerRgb = oklchToRgb(0.91, Math.min(c * 0.3, 0.035), h);
    const bubbleRgb = oklchToRgb(0.32, Math.min(c * 0.5, 0.06), h);
    const bgTopRgb = oklchToRgb(0.255, Math.min(c * 0.20, 0.022), h);
    const bgBottomRgb = oklchToRgb(0.228, Math.min(c * 0.16, 0.016), h);
    const bgRgb = oklchToRgb(0.242, Math.min(c * 0.18, 0.019), h);
    const glow1 = oklchToRgb(0.50, Math.min(c * 0.75, 0.085), h);
    const glow2 = oklchToRgb(0.45, Math.min(c * 0.60, 0.070), h2);
    const accentHex = rgbToHex(accentRgb);
    const bgTop = rgbToHex(bgTopRgb);
    const bgBottom = rgbToHex(bgBottomRgb);
    return {
      bgTop,
      bgBottom,
      accentHex,
      vars: {
        '--accent': accentHex,
        '--accent-rgb': `${accentRgb[0]}, ${accentRgb[1]}, ${accentRgb[2]}`,
        '--accent-2': rgbToHex(accent2Rgb),
        '--on-accent': rgbToHex(onAccentRgb),
        '--accent-container': rgbToHex(containerRgb),
        '--on-accent-container': rgbToHex(onContainerRgb),
        '--user-bubble': rgbToHex(bubbleRgb),
        '--bg-top': bgTop,
        '--bg-bottom': bgBottom,
        '--bg': rgbToHex(bgRgb),
        '--glow-primary': `rgba(${glow1[0]}, ${glow1[1]}, ${glow1[2]}, .26)`,
        '--glow-secondary': `rgba(${glow2[0]}, ${glow2[1]}, ${glow2[2]}, .22)`,
      },
    };
  }

  const white: Rgb = [255, 255, 255];
  const surfaceRefLight: Rgb = [222, 227, 237];
  let accentL = 0.49;
  let accentRgb = oklchToRgb(accentL, c, h);
  while (
    (contrastRatio(accentRgb, white) < 5.2 || contrastRatio(accentRgb, surfaceRefLight) < 4.5)
    && accentL > 0.30
  ) {
    accentL -= 0.015;
    accentRgb = oklchToRgb(accentL, c, h);
  }
  const accent2Rgb = oklchToRgb(Math.max(0.26, accentL - 0.06), c, h);
  const containerRgb = oklchToRgb(0.925, Math.min(c * 0.42, 0.048), h);
  const onContainerRgb = oklchToRgb(0.32, Math.min(c * 0.65, 0.075), h);
  const bubbleRgb = oklchToRgb(0.912, Math.min(c * 0.48, 0.055), h);
  const bgTopRgb = oklchToRgb(0.955, Math.min(c * 0.24, 0.028), h);
  const bgBottomRgb = oklchToRgb(0.978, Math.min(c * 0.12, 0.014), h);
  const bgRgb = oklchToRgb(0.967, Math.min(c * 0.18, 0.021), h);
  const glow1 = oklchToRgb(0.83, Math.min(c * 0.62, 0.075), h);
  const glow2 = oklchToRgb(0.85, Math.min(c * 0.50, 0.060), h2);
  const accentHex = rgbToHex(accentRgb);
  const bgTop = rgbToHex(bgTopRgb);
  const bgBottom = rgbToHex(bgBottomRgb);
  return {
    bgTop,
    bgBottom,
    accentHex,
    vars: {
      '--accent': accentHex,
      '--accent-rgb': `${accentRgb[0]}, ${accentRgb[1]}, ${accentRgb[2]}`,
      '--accent-2': rgbToHex(accent2Rgb),
      '--on-accent': '#ffffff',
      '--accent-container': rgbToHex(containerRgb),
      '--on-accent-container': rgbToHex(onContainerRgb),
      '--user-bubble': rgbToHex(bubbleRgb),
      '--bg-top': bgTop,
      '--bg-bottom': bgBottom,
      '--bg': rgbToHex(bgRgb),
      '--glow-primary': `rgba(${glow1[0]}, ${glow1[1]}, ${glow1[2]}, .38)`,
      '--glow-secondary': `rgba(${glow2[0]}, ${glow2[1]}, ${glow2[2]}, .34)`,
    },
  };
}

export function customPreviewHex(resolved: 'dark' | 'light', hue: number, chroma: number): string {
  return deriveCustomPalette(resolved, hue, chroma).accentHex;
}

type ThemeSnapshot = {
  mode: ThemeMode;
  resolved: 'dark' | 'light';
  accent: AccentPreset;
  iconStyle: IconStyle;
  customHue: number;
  customChroma: number;
};

const SERVER_SNAPSHOT: ThemeSnapshot = {
  mode: 'dark',
  resolved: 'dark',
  accent: 'mist',
  iconStyle: 'duotone',
  customHue: DEFAULT_CUSTOM_HUE,
  customChroma: DEFAULT_CUSTOM_CHROMA,
};

let currentMode: ThemeMode = 'dark';
let currentAccent: AccentPreset = 'mist';
let currentResolved: 'dark' | 'light' = 'dark';
let currentIconStyle: IconStyle = 'duotone';
let currentCustomHue = DEFAULT_CUSTOM_HUE;
let currentCustomChroma = DEFAULT_CUSTOM_CHROMA;
let snapshot: ThemeSnapshot = SERVER_SNAPSHOT;
let initialized = false;
const listeners = new Set<() => void>();

function normalizeHue(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_CUSTOM_HUE;
  return ((Math.round(value) % 360) + 360) % 360;
}

function normalizeChroma(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_CUSTOM_CHROMA;
  return Math.round(Math.max(0.02, Math.min(0.16, value)) * 1000) / 1000;
}

function readStoredMode(): ThemeMode {
  try {
    if (typeof localStorage === 'undefined') return 'dark';
    const raw = localStorage.getItem(THEME_KEY);
    return VALID_MODES.includes(raw as ThemeMode) ? (raw as ThemeMode) : 'dark';
  } catch {
    return 'dark';
  }
}

function readStoredAccent(): AccentPreset {
  try {
    if (typeof localStorage === 'undefined') return 'mist';
    const raw = localStorage.getItem(ACCENT_KEY);
    return VALID_ACCENTS.includes(raw as AccentPreset) ? (raw as AccentPreset) : 'mist';
  } catch {
    return 'mist';
  }
}

function readStoredIconStyle(): IconStyle {
  try {
    if (typeof localStorage === 'undefined') return 'duotone';
    const raw = localStorage.getItem(ICON_STYLE_KEY);
    return VALID_ICON_STYLES.includes(raw as IconStyle) ? (raw as IconStyle) : 'duotone';
  } catch {
    return 'duotone';
  }
}

function readStoredHue(): number {
  try {
    if (typeof localStorage === 'undefined') return DEFAULT_CUSTOM_HUE;
    const raw = localStorage.getItem(CUSTOM_HUE_KEY);
    if (raw === null) return DEFAULT_CUSTOM_HUE;
    return normalizeHue(Number(raw));
  } catch {
    return DEFAULT_CUSTOM_HUE;
  }
}

function readStoredChroma(): number {
  try {
    if (typeof localStorage === 'undefined') return DEFAULT_CUSTOM_CHROMA;
    const raw = localStorage.getItem(CUSTOM_CHROMA_KEY);
    if (raw === null) return DEFAULT_CUSTOM_CHROMA;
    return normalizeChroma(Number(raw));
  } catch {
    return DEFAULT_CUSTOM_CHROMA;
  }
}

function systemPrefersLight(): boolean {
  try {
    return typeof window !== 'undefined'
      && typeof window.matchMedia === 'function'
      && window.matchMedia('(prefers-color-scheme: light)').matches;
  } catch {
    return false;
  }
}

function resolveMode(mode: ThemeMode): 'dark' | 'light' {
  if (mode === 'light' || mode === 'dark') return mode;
  return systemPrefersLight() ? 'light' : 'dark';
}

function syncSnapshot() {
  if (
    snapshot.mode !== currentMode
    || snapshot.resolved !== currentResolved
    || snapshot.accent !== currentAccent
    || snapshot.iconStyle !== currentIconStyle
    || snapshot.customHue !== currentCustomHue
    || snapshot.customChroma !== currentCustomChroma
  ) {
    snapshot = {
      mode: currentMode,
      resolved: currentResolved,
      accent: currentAccent,
      iconStyle: currentIconStyle,
      customHue: currentCustomHue,
      customChroma: currentCustomChroma,
    };
  }
}

function applyDomTheme() {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  root.dataset.theme = currentResolved;
  root.dataset.accent = currentAccent;
  root.dataset.iconStyle = currentIconStyle;
  root.style.colorScheme = currentResolved;

  let statusBarColor: string;
  let navigationBarColor: string;
  if (currentAccent === 'custom') {
    const derived = deriveCustomPalette(currentResolved, currentCustomHue, currentCustomChroma);
    for (const key of CUSTOM_CSS_VARS) {
      root.style.setProperty(key, derived.vars[key]);
    }
    statusBarColor = derived.bgTop;
    navigationBarColor = derived.bgBottom;
  } else {
    for (const key of CUSTOM_CSS_VARS) {
      root.style.removeProperty(key);
    }
    statusBarColor = THEME_COLORS[currentResolved][currentAccent];
    navigationBarColor = NAV_COLORS[currentResolved][currentAccent];
  }

  let meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (!meta && document.head) {
    meta = document.createElement('meta');
    meta.name = 'theme-color';
    document.head.appendChild(meta);
  }
  if (meta) meta.content = statusBarColor;
  try {
    if (Capacitor.isNativePlatform()) {
      void systemAppearance.setAppearance({
        light: currentResolved === 'light',
        statusBarColor,
        navigationBarColor,
      }).catch(() => {});
    }
  } catch {
    /* Running without the native SystemAppearance plugin. */
  }
}

function notify() {
  syncSnapshot();
  for (const listener of listeners) listener();
}

function handleSystemChange() {
  if (currentMode !== 'system') return;
  const next = resolveMode('system');
  if (next === currentResolved) return;
  currentResolved = next;
  applyDomTheme();
  notify();
}

function handleStorage(event: StorageEvent) {
  if (
    event.key !== THEME_KEY
    && event.key !== ACCENT_KEY
    && event.key !== ICON_STYLE_KEY
    && event.key !== CUSTOM_HUE_KEY
    && event.key !== CUSTOM_CHROMA_KEY
  ) return;
  const nextMode = readStoredMode();
  const nextAccent = readStoredAccent();
  const nextResolved = resolveMode(nextMode);
  const nextIconStyle = readStoredIconStyle();
  const nextHue = readStoredHue();
  const nextChroma = readStoredChroma();
  if (
    nextMode === currentMode
    && nextAccent === currentAccent
    && nextResolved === currentResolved
    && nextIconStyle === currentIconStyle
    && nextHue === currentCustomHue
    && nextChroma === currentCustomChroma
  ) return;
  currentMode = nextMode;
  currentAccent = nextAccent;
  currentResolved = nextResolved;
  currentIconStyle = nextIconStyle;
  currentCustomHue = nextHue;
  currentCustomChroma = nextChroma;
  applyDomTheme();
  notify();
}

export function initTheme(): void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  currentMode = readStoredMode();
  currentAccent = readStoredAccent();
  currentResolved = resolveMode(currentMode);
  currentIconStyle = readStoredIconStyle();
  currentCustomHue = readStoredHue();
  currentCustomChroma = readStoredChroma();
  syncSnapshot();
  applyDomTheme();
  if (initialized) return;
  initialized = true;
  try {
    if (typeof window.matchMedia === 'function') {
      const mql = window.matchMedia('(prefers-color-scheme: light)');
      if (typeof mql.addEventListener === 'function') {
        mql.addEventListener('change', handleSystemChange);
      } else if (typeof mql.addListener === 'function') {
        mql.addListener(handleSystemChange);
      }
    }
    window.addEventListener('storage', handleStorage);
  } catch {
    /* Running in a restricted environment without media query or storage events. */
  }
}

function setMode(mode: ThemeMode) {
  if (!VALID_MODES.includes(mode)) return;
  if (!initialized && typeof window !== 'undefined') initTheme();
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(THEME_KEY, mode);
  } catch { /* Keep selection in memory when storage is unavailable. */ }
  const nextResolved = resolveMode(mode);
  if (mode === currentMode && nextResolved === currentResolved) return;
  currentMode = mode;
  currentResolved = nextResolved;
  applyDomTheme();
  notify();
}

function setAccent(accent: AccentPreset) {
  if (!VALID_ACCENTS.includes(accent)) return;
  if (!initialized && typeof window !== 'undefined') initTheme();
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(ACCENT_KEY, accent);
  } catch { /* Keep selection in memory when storage is unavailable. */ }
  if (accent === currentAccent) return;
  currentAccent = accent;
  applyDomTheme();
  notify();
}

function setIconStyle(style: IconStyle) {
  if (!VALID_ICON_STYLES.includes(style)) return;
  if (!initialized && typeof window !== 'undefined') initTheme();
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(ICON_STYLE_KEY, style);
  } catch { /* Keep selection in memory when storage is unavailable. */ }
  if (style === currentIconStyle) return;
  currentIconStyle = style;
  applyDomTheme();
  notify();
}

function setCustomColor(hue: number, chroma?: number) {
  if (!initialized && typeof window !== 'undefined') initTheme();
  const nextHue = normalizeHue(hue);
  const nextChroma = chroma === undefined ? currentCustomChroma : normalizeChroma(chroma);
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(CUSTOM_HUE_KEY, String(nextHue));
      localStorage.setItem(CUSTOM_CHROMA_KEY, String(nextChroma));
      if (currentAccent !== 'custom') localStorage.setItem(ACCENT_KEY, 'custom');
    }
  } catch { /* Keep selection in memory when storage is unavailable. */ }
  if (nextHue === currentCustomHue && nextChroma === currentCustomChroma && currentAccent === 'custom') return;
  currentCustomHue = nextHue;
  currentCustomChroma = nextChroma;
  currentAccent = 'custom';
  applyDomTheme();
  notify();
}

function subscribe(listener: () => void) {
  if (!initialized && typeof window !== 'undefined') initTheme();
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function getSnapshot(): ThemeSnapshot {
  if (!initialized && typeof window !== 'undefined') initTheme();
  return snapshot;
}

function getServerSnapshot(): ThemeSnapshot {
  return SERVER_SNAPSHOT;
}

export function useTheme(): {
  mode: ThemeMode;
  resolved: 'dark' | 'light';
  accent: AccentPreset;
  iconStyle: IconStyle;
  customHue: number;
  customChroma: number;
  setMode: (m: ThemeMode) => void;
  setAccent: (a: AccentPreset) => void;
  setIconStyle: (s: IconStyle) => void;
  setCustomColor: (hue: number, chroma?: number) => void;
} {
  const current = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
  return {
    mode: current.mode,
    resolved: current.resolved,
    accent: current.accent,
    iconStyle: current.iconStyle,
    customHue: current.customHue,
    customChroma: current.customChroma,
    setMode,
    setAccent,
    setIconStyle,
    setCustomColor,
  };
}
