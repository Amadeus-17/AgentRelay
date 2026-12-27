import {
  COMPANION_SKIN_META,
  DA_FEI_YU_SPRITE_SPEC,
  resolveCompanionExpressionKey,
  SKIN_PERSONA_PRESETS,
  type BuiltinCompanionSkinId,
  type CompanionExpressionKey,
  type CompanionPetBubbles,
  type CompanionSkinId,
  type CompanionSkinMeta,
  type CompanionSpriteStripSpec,
  type SkinPersonaPreset,
} from './skins';

const xiaoLiIdle = new URL('./xiao-li-idle.webp', import.meta.url).href;
const xiaoLiHappy = new URL('./xiao-li-happy.webp', import.meta.url).href;
const xiaoLiShy = new URL('./xiao-li-shy.webp', import.meta.url).href;
const xiaoLiChibi = new URL('./xiao-li-chibi.webp', import.meta.url).href;
const cloudFoxIdle = new URL('./cloud-fox-idle.webp', import.meta.url).href;
const cloudFoxChibi = new URL('./cloud-fox-chibi.webp', import.meta.url).href;
const daFeiYuIdle = new URL('./da-fei-yu-idle.webp', import.meta.url).href;
const daFeiYuHappy = new URL('./da-fei-yu-happy.webp', import.meta.url).href;
const daFeiYuChibi = new URL('./da-fei-yu-chibi.webp', import.meta.url).href;
const daFeiYuPetStrip = new URL('./da-fei-yu-pet-strip.webp', import.meta.url).href;

export {
  COMPANION_SKIN_META,
  DA_FEI_YU_SPRITE_SPEC,
  resolveCompanionExpressionKey,
  SKIN_PERSONA_PRESETS,
  type BuiltinCompanionSkinId,
  type CompanionExpressionKey,
  type CompanionPetBubbles,
  type CompanionSkinId,
  type CompanionSkinMeta,
  type CompanionSpriteStripSpec,
  type SkinPersonaPreset,
};

export const COMPANION_ART = {
  xiaoLi: {
    idle: xiaoLiIdle,
    happy: xiaoLiHappy,
    shy: xiaoLiShy,
    chibi: xiaoLiChibi,
  },
  daFeiYu: {
    idle: daFeiYuIdle,
    happy: daFeiYuHappy,
    chibi: daFeiYuChibi,
    petStrip: daFeiYuPetStrip,
  },
  cloudFox: {
    idle: cloudFoxIdle,
    chibi: cloudFoxChibi,
  },
} as const;

export interface CompanionStageLayer {
  readonly key: CompanionExpressionKey;
  readonly src: string;
}

export interface CompanionSkinEntry extends CompanionSkinMeta {
  readonly stageLayers?: readonly CompanionStageLayer[];
  readonly chibiSrc?: string;
  readonly petStripSrc?: string;
}

export const COMPANION_SKINS: Record<CompanionSkinId, CompanionSkinEntry> = {
  'xiao-li': {
    ...COMPANION_SKIN_META['xiao-li'],
    stageLayers: [
      { key: 'idle', src: xiaoLiIdle },
      { key: 'happy', src: xiaoLiHappy },
      { key: 'shy', src: xiaoLiShy },
    ],
    chibiSrc: xiaoLiChibi,
  },
  'da-fei-yu': {
    ...COMPANION_SKIN_META['da-fei-yu'],
    stageLayers: [
      { key: 'idle', src: daFeiYuIdle },
      { key: 'happy', src: daFeiYuHappy },
    ],
    chibiSrc: daFeiYuChibi,
    petStripSrc: daFeiYuPetStrip,
  },
  'cloud-fox': {
    ...COMPANION_SKIN_META['cloud-fox'],
    stageLayers: [{ key: 'idle', src: cloudFoxIdle }],
    chibiSrc: cloudFoxChibi,
  },
  'pro-butler': {
    ...COMPANION_SKIN_META['pro-butler'],
  },
  custom: {
    ...COMPANION_SKIN_META.custom,
  },
};

export type XiaoLiExpressionKey = CompanionExpressionKey;

export function resolveCompanionPortrait(avatar: CompanionSkinId, mood: string): string {
  const expr = resolveCompanionExpressionKey(avatar, mood);
  if (avatar === 'da-fei-yu') {
    return expr === 'happy' ? daFeiYuHappy : daFeiYuIdle;
  }
  if (avatar === 'cloud-fox') {
    return cloudFoxIdle;
  }
  if (expr === 'happy') return xiaoLiHappy;
  if (expr === 'shy') return xiaoLiShy;
  return xiaoLiIdle;
}

export function resolveXiaoLiPortrait(mood: string): string {
  return resolveCompanionPortrait('xiao-li', mood);
}

export function resolveXiaoLiExpressionKey(mood: string): XiaoLiExpressionKey {
  return resolveCompanionExpressionKey('xiao-li', mood);
}
