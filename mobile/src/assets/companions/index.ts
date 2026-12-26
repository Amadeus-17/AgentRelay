import xiaoLiIdle from './xiao-li-idle.webp';
import xiaoLiHappy from './xiao-li-happy.webp';
import xiaoLiShy from './xiao-li-shy.webp';
import xiaoLiChibi from './xiao-li-chibi.webp';
import cloudFoxIdle from './cloud-fox-idle.webp';
import cloudFoxChibi from './cloud-fox-chibi.webp';

export const COMPANION_ART = {
  xiaoLi: {
    idle: xiaoLiIdle,
    happy: xiaoLiHappy,
    shy: xiaoLiShy,
    chibi: xiaoLiChibi,
  },
  cloudFox: {
    idle: cloudFoxIdle,
    chibi: cloudFoxChibi,
  },
} as const;

export type XiaoLiExpressionKey = 'idle' | 'happy' | 'shy';

export function resolveXiaoLiPortrait(mood: string): string {
  if (mood === 'happy' || mood === 'speaking') return xiaoLiHappy;
  if (mood === 'shy') return xiaoLiShy;
  return xiaoLiIdle;
}

export function resolveXiaoLiExpressionKey(mood: string): XiaoLiExpressionKey {
  if (mood === 'happy' || mood === 'speaking') return 'happy';
  if (mood === 'shy') return 'shy';
  return 'idle';
}
