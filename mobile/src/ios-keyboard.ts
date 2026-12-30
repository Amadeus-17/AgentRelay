import { Capacitor } from '@capacitor/core';

export function computeIosKeyboardInset(
  innerHeight: number,
  visualHeight: number,
  visualOffsetTop: number,
): number {
  if (!Number.isFinite(innerHeight) || !Number.isFinite(visualHeight) || !Number.isFinite(visualOffsetTop)) {
    return 0;
  }
  return Math.max(0, Math.round(innerHeight - (visualHeight + visualOffsetTop)));
}

let installed = false;

export function installIosViewportGuard(): void {
  if (installed || Capacitor.getPlatform() !== 'ios' || typeof window === 'undefined' || typeof document === 'undefined') {
    return;
  }
  installed = true;

  const root = document.documentElement;
  root.setAttribute('data-platform', 'ios');

  let rafId = 0;

  const sync = () => {
    const vv = window.visualViewport;
    const inset = vv
      ? computeIosKeyboardInset(window.innerHeight, vv.height, vv.offsetTop)
      : 0;
    root.style.setProperty('--dd-ios-kb-inset', `${inset}px`);
    if (inset > 50) {
      root.setAttribute('data-ios-kb', 'open');
    } else {
      root.removeAttribute('data-ios-kb');
    }
    if (window.scrollY !== 0) {
      window.scrollTo(0, 0);
    }
  };

  const scheduleSync = () => {
    sync();
    if (typeof requestAnimationFrame === 'function') {
      cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(sync);
    }
  };

  sync();

  window.visualViewport?.addEventListener('resize', sync);
  window.visualViewport?.addEventListener('scroll', sync);
  window.addEventListener('focusin', scheduleSync);
  window.addEventListener('focusout', scheduleSync);
}
