import { useCallback, useEffect, useState } from 'react';
import {
  COMPANION_SKIN_META,
  SKIN_PERSONA_PRESETS,
  type BuiltinCompanionSkinId,
} from '../../assets/companions/skins';

export { SKIN_PERSONA_PRESETS, type BuiltinCompanionSkinId };

export type ButlerStageMode = 'stage' | 'orb' | 'off';
export type ButlerAvatarId = 'xiao-li' | 'da-fei-yu' | 'pro-butler' | 'cloud-fox' | 'custom';
export type ButlerBackdropMode = 'theme' | 'scene' | 'image';
export type ButlerSceneId = 'aurora' | 'sunset' | 'forest' | 'sakura';
export type ButlerTalkStyle = 'bubbles' | 'page';
export type ComposerPetAvatarId = 'none' | 'xiao-li' | 'da-fei-yu' | 'pro-orb' | 'cloud-fox' | 'custom';
export type ComposerPetSize = 'small' | 'medium' | 'large' | 'custom';

export const BUTLER_ROLES = [
  '猫娘小璃，灵巧温柔，偶尔说喵，言简意赅',
  '专业管家，简洁直接，先说结论',
] as const;

const PRO_STYLE_KEYWORDS = /(?:专业管家|简洁管家|星轨管家|冷静专业|商务助手|专业助手|professional\s+butler|pro\s+butler)/i;
const COMPANION_CUES = /(?:小璃|猫娘|喵|大肥鱼|肥鱼|胖鱼|泡泡|灵狐|狐狸|小狐|萌|可爱|撒娇|贴心伙伴)/i;

export function isProStyle(style: string): boolean {
  const trimmed = style.trim();
  if (!trimmed) return false;
  if (trimmed === BUTLER_ROLES[1]) return true;
  if (COMPANION_CUES.test(trimmed)) return false;
  return PRO_STYLE_KEYWORDS.test(trimmed);
}

export interface ComposerPetSettings {
  avatar: ComposerPetAvatarId;
  size: ComposerPetSize;
  customPx: number;
  quiet: boolean;
  fadeIdle: boolean;
  position: number;
  hiddenUntil?: number;
}

export interface ButlerCompanionSettings {
  stageMode: ButlerStageMode;
  showChatStage?: boolean;
  avatar: ButlerAvatarId;
  avatarLocked?: boolean;
  hasCustomPortrait: boolean;
  scale: number;
  offsetX: number;
  offsetY: number;
  motionBreathingBlink: boolean;
  gazeTracking: boolean;
  touchReactions: boolean;
  lowPower: boolean;
  backdrop: ButlerBackdropMode;
  scene: ButlerSceneId;
  backdropBlur: number;
  backdropDim: number;
  hasCustomBackdrop: boolean;
  talkStyle: ButlerTalkStyle;
  customName: string;
  callMe: string;
  voiceTts: boolean;
  voiceRate: number;
  voicePitch: number;
  pet: ComposerPetSettings;
}

export const COMPANION_SETTINGS_KEY = 'agentrelay.butler.companion.v1';
export const CUSTOM_PORTRAIT_KEY = 'agentrelay.butler.portrait.v1';
export const CUSTOM_BACKDROP_KEY = 'agentrelay.butler.backdrop.v1';
export const COMPANION_SETTINGS_EVENT = 'agentrelay-companion-settings';

const MAX_DATA_URL_BYTES = 120 * 1024;

export const DEFAULT_COMPOSER_PET: ComposerPetSettings = {
  avatar: 'xiao-li',
  size: 'medium',
  customPx: 54,
  quiet: false,
  fadeIdle: true,
  position: 0.78,
};

export const DEFAULT_COMPANION_SETTINGS: ButlerCompanionSettings = {
  stageMode: 'stage',
  showChatStage: true,
  avatar: 'xiao-li',
  avatarLocked: false,
  hasCustomPortrait: false,
  scale: 1,
  offsetX: 0,
  offsetY: 0,
  motionBreathingBlink: true,
  gazeTracking: true,
  touchReactions: true,
  lowPower: false,
  backdrop: 'theme',
  scene: 'aurora',
  backdropBlur: 6,
  backdropDim: 0.28,
  hasCustomBackdrop: false,
  talkStyle: 'bubbles',
  customName: '',
  callMe: '',
  voiceTts: false,
  voiceRate: 1,
  voicePitch: 1.05,
  pet: { ...DEFAULT_COMPOSER_PET },
};

const STAGE_MODES = new Set<ButlerStageMode>(['stage', 'orb', 'off']);
const AVATAR_IDS = new Set<ButlerAvatarId>(['xiao-li', 'da-fei-yu', 'pro-butler', 'cloud-fox', 'custom']);
const BACKDROP_MODES = new Set<ButlerBackdropMode>(['theme', 'scene', 'image']);
const SCENE_IDS = new Set<ButlerSceneId>(['aurora', 'sunset', 'forest', 'sakura']);
const TALK_STYLES = new Set<ButlerTalkStyle>(['bubbles', 'page']);
const PET_AVATARS = new Set<ComposerPetAvatarId>(['none', 'xiao-li', 'da-fei-yu', 'pro-orb', 'cloud-fox', 'custom']);
const PET_SIZES = new Set<ComposerPetSize>(['small', 'medium', 'large', 'custom']);

function clamp(value: unknown, min: number, max: number, fallback: number): number {
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, num));
}

function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function safeStorageGet(key: string): string | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function safeStorageSet(key: string, value: string): boolean {
  try {
    if (typeof localStorage === 'undefined') return false;
    localStorage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

function safeStorageRemove(key: string): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.removeItem(key);
  } catch {
    /* ignore storage cleanup errors */
  }
}

function isSafeDataImageUrl(value: string | null): value is string {
  return typeof value === 'string' && /^data:image\/(?:png|jpeg|jpg|webp|gif|avif);base64,/i.test(value);
}

function sanitizePet(raw: unknown): ComposerPetSettings {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const avatar = PET_AVATARS.has(obj.avatar as ComposerPetAvatarId)
    ? (obj.avatar as ComposerPetAvatarId)
    : DEFAULT_COMPOSER_PET.avatar;
  const size = PET_SIZES.has(obj.size as ComposerPetSize)
    ? (obj.size as ComposerPetSize)
    : DEFAULT_COMPOSER_PET.size;
  const hiddenRaw = typeof obj.hiddenUntil === 'number' && Number.isFinite(obj.hiddenUntil) && obj.hiddenUntil > 0
    ? obj.hiddenUntil
    : undefined;
  return {
    avatar,
    size,
    customPx: Math.round(clamp(obj.customPx, 32, 80, DEFAULT_COMPOSER_PET.customPx)),
    quiet: typeof obj.quiet === 'boolean' ? obj.quiet : DEFAULT_COMPOSER_PET.quiet,
    fadeIdle: typeof obj.fadeIdle === 'boolean' ? obj.fadeIdle : DEFAULT_COMPOSER_PET.fadeIdle,
    position: roundTo(clamp(obj.position, 0.12, 0.86, DEFAULT_COMPOSER_PET.position), 3),
    ...(hiddenRaw ? { hiddenUntil: hiddenRaw } : {}),
  };
}

function sanitizeSettings(raw: unknown): ButlerCompanionSettings {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const portraitPresent = isSafeDataImageUrl(safeStorageGet(CUSTOM_PORTRAIT_KEY));
  const backdropPresent = isSafeDataImageUrl(safeStorageGet(CUSTOM_BACKDROP_KEY));
  const stageMode = STAGE_MODES.has(obj.stageMode as ButlerStageMode)
    ? (obj.stageMode as ButlerStageMode)
    : DEFAULT_COMPANION_SETTINGS.stageMode;
  const avatar = AVATAR_IDS.has(obj.avatar as ButlerAvatarId)
    ? (obj.avatar as ButlerAvatarId)
    : DEFAULT_COMPANION_SETTINGS.avatar;
  const backdrop = BACKDROP_MODES.has(obj.backdrop as ButlerBackdropMode)
    ? (obj.backdrop as ButlerBackdropMode)
    : DEFAULT_COMPANION_SETTINGS.backdrop;
  const scene = SCENE_IDS.has(obj.scene as ButlerSceneId)
    ? (obj.scene as ButlerSceneId)
    : DEFAULT_COMPANION_SETTINGS.scene;
  const talkStyle = TALK_STYLES.has(obj.talkStyle as ButlerTalkStyle)
    ? (obj.talkStyle as ButlerTalkStyle)
    : DEFAULT_COMPANION_SETTINGS.talkStyle;

  return {
    stageMode,
    showChatStage: typeof obj.showChatStage === 'boolean' ? obj.showChatStage : DEFAULT_COMPANION_SETTINGS.showChatStage,
    avatar,
    avatarLocked: typeof obj.avatarLocked === 'boolean' ? obj.avatarLocked : DEFAULT_COMPANION_SETTINGS.avatarLocked,
    hasCustomPortrait: portraitPresent || (typeof obj.hasCustomPortrait === 'boolean' ? obj.hasCustomPortrait && portraitPresent : false),
    scale: roundTo(clamp(obj.scale, 0.6, 1.6, DEFAULT_COMPANION_SETTINGS.scale), 2),
    offsetX: Math.round(clamp(obj.offsetX, -30, 30, DEFAULT_COMPANION_SETTINGS.offsetX)),
    offsetY: Math.round(clamp(obj.offsetY, -40, 40, DEFAULT_COMPANION_SETTINGS.offsetY)),
    motionBreathingBlink: typeof obj.motionBreathingBlink === 'boolean' ? obj.motionBreathingBlink : DEFAULT_COMPANION_SETTINGS.motionBreathingBlink,
    gazeTracking: typeof obj.gazeTracking === 'boolean' ? obj.gazeTracking : DEFAULT_COMPANION_SETTINGS.gazeTracking,
    touchReactions: typeof obj.touchReactions === 'boolean' ? obj.touchReactions : DEFAULT_COMPANION_SETTINGS.touchReactions,
    lowPower: typeof obj.lowPower === 'boolean' ? obj.lowPower : DEFAULT_COMPANION_SETTINGS.lowPower,
    backdrop,
    scene,
    backdropBlur: Math.round(clamp(obj.backdropBlur, 0, 24, DEFAULT_COMPANION_SETTINGS.backdropBlur)),
    backdropDim: roundTo(clamp(obj.backdropDim, 0, 0.68, DEFAULT_COMPANION_SETTINGS.backdropDim), 2),
    hasCustomBackdrop: backdropPresent || (typeof obj.hasCustomBackdrop === 'boolean' ? obj.hasCustomBackdrop && backdropPresent : false),
    talkStyle,
    customName: typeof obj.customName === 'string' ? obj.customName.slice(0, 16) : '',
    callMe: typeof obj.callMe === 'string' ? obj.callMe.slice(0, 16) : '',
    voiceTts: typeof obj.voiceTts === 'boolean' ? obj.voiceTts : DEFAULT_COMPANION_SETTINGS.voiceTts,
    voiceRate: roundTo(clamp(obj.voiceRate, 0.75, 1.35, DEFAULT_COMPANION_SETTINGS.voiceRate), 2),
    voicePitch: roundTo(clamp(obj.voicePitch, 0.8, 1.3, DEFAULT_COMPANION_SETTINGS.voicePitch), 2),
    pet: sanitizePet(obj.pet),
  };
}

function broadcastCompanionSettings(next: ButlerCompanionSettings): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent<ButlerCompanionSettings>(COMPANION_SETTINGS_EVENT, { detail: next }));
}

export function loadCompanionSettings(): ButlerCompanionSettings {
  const raw = safeStorageGet(COMPANION_SETTINGS_KEY);
  if (!raw) return sanitizeSettings(null);
  try {
    return sanitizeSettings(JSON.parse(raw));
  } catch {
    return sanitizeSettings(null);
  }
}

export function updateCompanionSettings(patch: Partial<ButlerCompanionSettings>): ButlerCompanionSettings {
  const current = loadCompanionSettings();
  const merged = sanitizeSettings({
    ...current,
    ...patch,
    pet: patch.pet ? { ...current.pet, ...patch.pet } : current.pet,
  });
  safeStorageSet(COMPANION_SETTINGS_KEY, JSON.stringify(merged));
  broadcastCompanionSettings(merged);
  return merged;
}

export function updateComposerPet(patch: Partial<ComposerPetSettings>): ButlerCompanionSettings {
  const current = loadCompanionSettings();
  const nextPet: ComposerPetSettings = { ...current.pet, ...patch };
  if ('hiddenUntil' in patch && patch.hiddenUntil === undefined) {
    delete nextPet.hiddenUntil;
  }
  const merged = sanitizeSettings({ ...current, pet: nextPet });
  safeStorageSet(COMPANION_SETTINGS_KEY, JSON.stringify(merged));
  broadcastCompanionSettings(merged);
  return merged;
}

export function resetCompanionSettings(): ButlerCompanionSettings {
  const portraitPresent = isSafeDataImageUrl(safeStorageGet(CUSTOM_PORTRAIT_KEY));
  const backdropPresent = isSafeDataImageUrl(safeStorageGet(CUSTOM_BACKDROP_KEY));
  const next = sanitizeSettings({
    ...DEFAULT_COMPANION_SETTINGS,
    hasCustomPortrait: portraitPresent,
    hasCustomBackdrop: backdropPresent,
    pet: { ...DEFAULT_COMPOSER_PET },
  });
  safeStorageSet(COMPANION_SETTINGS_KEY, JSON.stringify(next));
  broadcastCompanionSettings(next);
  return next;
}

export function loadCustomPortrait(): string | null {
  const value = safeStorageGet(CUSTOM_PORTRAIT_KEY);
  return isSafeDataImageUrl(value) ? value : null;
}

export function saveCustomPortrait(dataUrl: string | null): boolean {
  if (!dataUrl) {
    safeStorageRemove(CUSTOM_PORTRAIT_KEY);
    const cur = loadCompanionSettings();
    updateCompanionSettings({
      hasCustomPortrait: false,
      avatar: cur.avatar === 'custom' ? 'xiao-li' : cur.avatar,
      avatarLocked: cur.avatar === 'custom' ? false : cur.avatarLocked,
    });
    return true;
  }
  if (!isSafeDataImageUrl(dataUrl) || dataUrl.length > MAX_DATA_URL_BYTES) return false;
  const ok = safeStorageSet(CUSTOM_PORTRAIT_KEY, dataUrl);
  if (ok) {
    updateCompanionSettings({ hasCustomPortrait: true, avatar: 'custom', avatarLocked: true });
  }
  return ok;
}

export function loadCustomBackdrop(): string | null {
  const value = safeStorageGet(CUSTOM_BACKDROP_KEY);
  return isSafeDataImageUrl(value) ? value : null;
}

export function saveCustomBackdrop(dataUrl: string | null): boolean {
  if (!dataUrl) {
    safeStorageRemove(CUSTOM_BACKDROP_KEY);
    const cur = loadCompanionSettings();
    updateCompanionSettings({
      hasCustomBackdrop: false,
      backdrop: cur.backdrop === 'image' ? 'theme' : cur.backdrop,
    });
    return true;
  }
  if (!isSafeDataImageUrl(dataUrl) || dataUrl.length > MAX_DATA_URL_BYTES) return false;
  const ok = safeStorageSet(CUSTOM_BACKDROP_KEY, dataUrl);
  if (ok) {
    updateCompanionSettings({ hasCustomBackdrop: true, backdrop: 'image' });
  }
  return ok;
}

export function useCompanionSettings(): [
  ButlerCompanionSettings,
  (patch: Partial<ButlerCompanionSettings>) => void,
  (patch: Partial<ComposerPetSettings>) => void,
] {
  const [settings, setSettings] = useState<ButlerCompanionSettings>(loadCompanionSettings);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    function onCustom(event: Event) {
      const detail = (event as CustomEvent<ButlerCompanionSettings>).detail;
      setSettings(detail ? sanitizeSettings(detail) : loadCompanionSettings());
    }
    function onStorage(event: StorageEvent) {
      if (
        event.key === COMPANION_SETTINGS_KEY ||
        event.key === CUSTOM_PORTRAIT_KEY ||
        event.key === CUSTOM_BACKDROP_KEY
      ) {
        setSettings(loadCompanionSettings());
      }
    }
    window.addEventListener(COMPANION_SETTINGS_EVENT, onCustom);
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener(COMPANION_SETTINGS_EVENT, onCustom);
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  const patchSettings = useCallback((patch: Partial<ButlerCompanionSettings>) => {
    setSettings(updateCompanionSettings(patch));
  }, []);

  const patchPet = useCallback((patch: Partial<ComposerPetSettings>) => {
    setSettings(updateComposerPet(patch));
  }, []);

  return [settings, patchSettings, patchPet];
}

export function useCustomAsset(kind: 'portrait' | 'backdrop'): string | null {
  const loader = kind === 'portrait' ? loadCustomPortrait : loadCustomBackdrop;
  const storageKey = kind === 'portrait' ? CUSTOM_PORTRAIT_KEY : CUSTOM_BACKDROP_KEY;
  const [asset, setAsset] = useState<string | null>(loader);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const sync = () => setAsset(loader());
    const onStorage = (event: StorageEvent) => {
      if (event.key === storageKey || event.key === COMPANION_SETTINGS_KEY) sync();
    };
    window.addEventListener(COMPANION_SETTINGS_EVENT, sync);
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener(COMPANION_SETTINGS_EVENT, sync);
      window.removeEventListener('storage', onStorage);
    };
  }, [loader, storageKey]);

  return asset;
}

export function useReducedMotion(): boolean {
  const [reduced, setReduced] = useState(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  });

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    const onChange = () => setReduced(mq.matches);
    mq.addEventListener?.('change', onChange);
    return () => mq.removeEventListener?.('change', onChange);
  }, []);

  return reduced;
}

export const BUTLER_STYLE_MAX_LENGTH = 240;

export function resolveButlerAvatar(settings: ButlerCompanionSettings, isPro: boolean): ButlerAvatarId {
  if (settings.avatarLocked) return settings.avatar;
  if (isPro) {
    return settings.avatar === 'xiao-li' || settings.avatar === 'pro-butler'
      ? 'pro-butler'
      : settings.avatar;
  }
  return settings.avatar === 'pro-butler' ? 'xiao-li' : settings.avatar;
}

export function resolveDefaultButlerName(settings: ButlerCompanionSettings, isPro: boolean): string {
  const avatar = resolveButlerAvatar(settings, isPro);
  if (avatar === 'custom' && isPro) return COMPANION_SKIN_META['pro-butler'].defaultName;
  return COMPANION_SKIN_META[avatar].defaultName;
}

export function resolveButlerDisplayName(settings: ButlerCompanionSettings, isPro: boolean): string {
  return settings.customName.trim() || resolveDefaultButlerName(settings, isPro);
}

const BUILTIN_SKIN_IDS: readonly BuiltinCompanionSkinId[] = ['xiao-li', 'da-fei-yu', 'cloud-fox', 'pro-butler'];

export function matchBuiltinPersonaPreset(style: string): BuiltinCompanionSkinId | null {
  const trimmed = style.trim();
  if (!trimmed) return null;
  for (const id of BUILTIN_SKIN_IDS) {
    if (SKIN_PERSONA_PRESETS[id].style === trimmed) return id;
  }
  return null;
}

export function isBuiltinOrEmptyStyle(style: string): boolean {
  return !style.trim() || matchBuiltinPersonaPreset(style) !== null;
}

export interface SkinSwitchStyleResult {
  nextStyle: string;
  autoSynced: boolean;
  offerSyncFor: BuiltinCompanionSkinId | null;
}

export function resolveSkinSwitchStyle(
  nextAvatar: ButlerAvatarId,
  currentStyle: string,
): SkinSwitchStyleResult {
  if (nextAvatar === 'custom') {
    return { nextStyle: currentStyle, autoSynced: false, offerSyncFor: null };
  }
  if (isBuiltinOrEmptyStyle(currentStyle)) {
    return {
      nextStyle: SKIN_PERSONA_PRESETS[nextAvatar].style,
      autoSynced: true,
      offerSyncFor: null,
    };
  }
  return {
    nextStyle: currentStyle,
    autoSynced: false,
    offerSyncFor: nextAvatar,
  };
}

export interface PersonaComboInfo {
  avatarLabel: string;
  toneLabel: string;
  badgeText: string;
  isPresetMismatch: boolean;
  matchedPreset: BuiltinCompanionSkinId | null;
}

export function describePersonaCombo(
  avatar: ButlerAvatarId,
  style: string,
): PersonaComboInfo {
  const avatarLabel = COMPANION_SKIN_META[avatar].label;
  const matchedPreset = matchBuiltinPersonaPreset(style);
  const toneLabel = matchedPreset
    ? SKIN_PERSONA_PRESETS[matchedPreset].toneLabel
    : !style.trim()
      ? '默认口吻'
      : '自定义口吻';
  const isPresetMismatch = avatar !== 'custom' && matchedPreset !== null && matchedPreset !== avatar;
  return {
    avatarLabel,
    toneLabel,
    badgeText: `${avatarLabel} · ${toneLabel}`,
    isPresetMismatch,
    matchedPreset,
  };
}

export type ButlerLineKind =
  | 'user'
  | 'assistant'
  | 'status_list'
  | 'disambiguation'
  | 'draft_prompt'
  | 'delivery_receipt'
  | 'error';

export interface ButlerHistoryLine {
  kind?: ButlerLineKind;
  mine?: boolean;
  text: string;
  error?: boolean;
}

const ALLOWED_HISTORY_KINDS = new Set<ButlerLineKind>([
  'user',
  'assistant',
  'status_list',
  'disambiguation',
]);

const BUTLER_ERROR_ONLY_RE = /^(?:出错了|请求失败|发送失败|暂时无法|没有收到回复|连接中断|图片请求失败|管家返回格式不正确|会话信息有误)/;

export function buildButlerPreviousHistory(
  lines: readonly ButlerHistoryLine[],
  maxTurns = 6,
  maxChars = 450,
): string[] {
  const out: string[] = [];
  for (const line of lines) {
    if (!line || line.error) continue;
    if (line.kind !== undefined && !ALLOWED_HISTORY_KINDS.has(line.kind)) continue;
    const body = typeof line.text === 'string' ? line.text.trim() : '';
    if (!body) continue;
    if (!line.mine && BUTLER_ERROR_ONLY_RE.test(body)) continue;
    const prefix = line.mine || line.kind === 'user' ? '用户: ' : '管家: ';
    const maxBody = Math.max(0, maxChars - prefix.length);
    const trimmed = body.length > maxBody
      ? (maxBody > 1 ? body.slice(0, maxBody - 1) + '…' : body.slice(0, maxBody))
      : body;
    out.push(prefix + trimmed);
  }
  return out.slice(-maxTurns);
}

export function composerPetPixelSize(pet: ComposerPetSettings): number {
  if (pet.size === 'small') return 42;
  if (pet.size === 'large') return 66;
  if (pet.size === 'custom') return Math.round(clamp(pet.customPx, 32, 80, 54));
  return 54;
}

export interface ButlerStyleBudget {
  effective: string;
  effectiveLength: number;
  rawLength: number;
  maxTotal: number;
  maxBase: number;
  baseLength: number;
  suffixLength: number;
  remaining: number;
  overLimit: boolean;
}

function styleExtrasFor(baseText: string, settings: Pick<ButlerCompanionSettings, 'customName' | 'callMe'>): string[] {
  const extras: string[] = [];
  const name = settings.customName.trim();
  const callMe = settings.callMe.trim();
  if (name && !baseText.includes(name)) {
    extras.push(`你的名字是「${name}」`);
  }
  if (callMe && !baseText.includes(callMe)) {
    extras.push(`称呼对方为「${callMe}」`);
  }
  return extras;
}

function joinButlerStyle(baseText: string, extras: string[]): string {
  if (!extras.length) return baseText;
  const suffix = extras.join('，');
  return baseText ? `${baseText}，${suffix}` : suffix;
}

export function getButlerStyleBudget(
  baseStyle: string,
  settings: Pick<ButlerCompanionSettings, 'customName' | 'callMe'>,
  maxTotal = BUTLER_STYLE_MAX_LENGTH,
): ButlerStyleBudget {
  const trimmedBase = baseStyle.trim();
  const rawExtras = styleExtrasFor(trimmedBase, settings);
  const rawCombined = joinButlerStyle(trimmedBase, rawExtras);
  const rawLength = rawCombined.length;

  let keptBase = trimmedBase;
  let extras = rawExtras;

  if (rawLength > maxTotal) {
    // Preserve customName & callMe intact; trim only the tail of baseStyle.
    for (let pass = 0; pass < 3; pass++) {
      const suffix = extras.join('，');
      const allowedBase = suffix.length
        ? Math.max(0, maxTotal - suffix.length - 1)
        : maxTotal;
      const sliced = keptBase.slice(0, allowedBase).trimEnd();
      const nextExtras = styleExtrasFor(sliced, settings);
      keptBase = sliced;
      extras = nextExtras;
      if (joinButlerStyle(keptBase, extras).length <= maxTotal) break;
    }
  }

  let effective = joinButlerStyle(keptBase, extras);
  if (effective.length > maxTotal) {
    effective = effective.slice(0, maxTotal);
  }

  const currentSuffix = rawExtras.join('，');
  const suffixLength = currentSuffix.length
    ? currentSuffix.length + (trimmedBase.length > 0 ? 1 : 0)
    : 0;
  const maxBase = Math.max(0, maxTotal - (currentSuffix.length ? currentSuffix.length + 1 : 0));
  const remaining = trimmedBase.length > 0
    ? Math.max(0, maxTotal - rawLength)
    : maxBase;

  return {
    effective,
    effectiveLength: effective.length,
    rawLength,
    maxTotal,
    maxBase,
    baseLength: trimmedBase.length,
    suffixLength,
    remaining,
    overLimit: rawLength > maxTotal,
  };
}

export function buildEffectiveButlerStyle(
  baseStyle: string,
  settings: Pick<ButlerCompanionSettings, 'customName' | 'callMe'>,
  maxTotal = BUTLER_STYLE_MAX_LENGTH,
): string {
  return getButlerStyleBudget(baseStyle, settings, maxTotal).effective;
}

export interface ButlerPinnedPayload {
  agent: 'codex' | 'claude' | 'antigravity';
  id: string;
  scope?: string;
}

export function toButlerPinned(
  row?: {
    agent: 'codex' | 'claude' | 'antigravity';
    id: string;
    ref?: { provider?: 'codex' | 'claude' | 'antigravity'; conversationId?: string; scope?: string };
  } | null,
): ButlerPinnedPayload | undefined {
  if (!row) return undefined;
  const agent = row.ref?.provider || row.agent;
  const id = row.ref?.conversationId || row.id;
  const scope = row.ref?.scope;
  return scope !== undefined ? { agent, id, scope } : { agent, id };
}

export interface ReplySpeechGuard {
  mounted: boolean;
  epochMatches: boolean;
  isOpen: boolean;
  isEnabled: boolean;
  visibilityState: DocumentVisibilityState | undefined;
  documentHidden: boolean;
  voiceTts: boolean;
  originMatches: boolean;
  ttsSupported: boolean;
}

export function shouldSpeakButlerReply(guard: ReplySpeechGuard): boolean {
  return (
    guard.mounted &&
    guard.epochMatches &&
    guard.isOpen &&
    guard.isEnabled &&
    guard.visibilityState === 'visible' &&
    !guard.documentHidden &&
    guard.voiceTts &&
    guard.originMatches &&
    guard.ttsSupported
  );
}

export function createEmptyButlerState(open = false) {
  return {
    photos: [] as never[],
    choices: undefined,
    include: undefined,
    why: undefined,
    open,
    lines: [] as never[],
    input: '',
    busy: false,
    target: undefined,
    pinned: undefined,
    openedFrom: undefined,
    explicitPin: undefined,
    activeViewId: undefined,
    draft: undefined,
    options: undefined,
    picker: false,
    hint: undefined,
  };
}

export function isConfirmedBackgroundThread(
  row?: { backgroundRunning?: boolean; backgroundState?: 'active' | 'stale' } | null,
): boolean {
  return Boolean(row && row.backgroundRunning === true && row.backgroundState === 'active');
}

export function pickButlerActiveThread<
  T extends { state: string; backgroundRunning?: boolean; backgroundState?: 'active' | 'stale' },
>(threads: readonly T[]): T | undefined {
  return (
    threads.find(t => t.state === 'waiting') ||
    threads.find(t => t.state === 'running') ||
    threads.find(t => isConfirmedBackgroundThread(t))
  );
}

/**
 * Downscales and compresses a user-picked image locally on <canvas> to a strict <=120 KB data: URL
 * compatible with CSP img-src 'self' data: blob:.
 */
export async function compressLocalImage(
  file: File,
  options: { maxEdge: number; maxBytes?: number; preserveAlpha?: boolean },
): Promise<string> {
  const maxBytes = Math.min(options.maxBytes ?? MAX_DATA_URL_BYTES, MAX_DATA_URL_BYTES);
  if (!file.size || file.size > 30 * 1024 * 1024 || !/^image\/(png|jpeg|jpg|webp|gif|avif|heic|heif|bmp)$/i.test(file.type)) {
    throw new Error('请选择 PNG、JPG 或 WebP 图片，单张不超过 30 MB。');
  }
  if (typeof createImageBitmap !== 'function' || typeof document === 'undefined') {
    throw new Error('当前环境不支持本地图片压缩。');
  }
  const bitmap = await createImageBitmap(file).catch(() => {
    throw new Error('无法解码这张图片，请换一张 PNG、JPG 或 WebP。');
  });
  const canvas = document.createElement('canvas');
  try {
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('无法处理图片，请稍后再试。');
    const edge = Math.max(bitmap.width, bitmap.height) || 1;
    let scale = Math.min(1, options.maxEdge / edge);

    // Probe WebP encoder support once on a 2x2 canvas
    let mime = 'image/jpeg';
    if (options.preserveAlpha || file.type === 'image/png' || file.type === 'image/webp') {
      canvas.width = 2;
      canvas.height = 2;
      if (canvas.toDataURL('image/webp', 0.8).startsWith('data:image/webp;')) {
        mime = 'image/webp';
      }
    }

    const paint = (k: number) => {
      canvas.width = Math.max(1, Math.round(bitmap.width * k));
      canvas.height = Math.max(1, Math.round(bitmap.height * k));
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      if (mime === 'image/jpeg') {
        ctx.fillStyle = '#1c1f26';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
      }
      ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    };

    const qualities = [0.86, 0.76, 0.66, 0.56];
    for (let step = 0; step < 6; step++) {
      paint(scale);
      for (const quality of qualities) {
        const url = canvas.toDataURL(mime, quality);
        if (url.length <= maxBytes) return url;
      }
      scale *= 0.78;
    }

    // Last-resort JPEG fallback if WebP didn't shrink enough
    mime = 'image/jpeg';
    paint(Math.max(0.18, scale));
    const fallback = canvas.toDataURL('image/jpeg', 0.52);
    if (fallback.length <= maxBytes) return fallback;
    throw new Error('图片体积过大，建议裁剪后再上传。');
  } finally {
    bitmap.close();
    canvas.width = 0;
    canvas.height = 0;
  }
}
