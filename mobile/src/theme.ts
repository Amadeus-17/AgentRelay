import { Capacitor, registerPlugin } from '@capacitor/core';
import { useLayoutEffect, useSyncExternalStore } from 'react';

export type ThemeMode = 'dark' | 'light' | 'system';

declare global {
  interface Window {
    __relayTheme?: (systemDark?: boolean, mode?: ThemeMode) => ThemeMode;
  }
}

const appearance = registerPlugin<{ set(options: { mode: ThemeMode; dark: boolean }): Promise<void> }>('AppAppearance');
const listeners = new Set<() => void>();
const resolveTheme = typeof window !== 'undefined' && window.__relayTheme;
let mode: ThemeMode = resolveTheme ? resolveTheme() : 'dark';
let darkChrome = 0;

const isDark = () => document.documentElement.dataset.theme === 'dark';

function syncChrome() {
  if (!Capacitor.isNativePlatform()) return;
  const dark = darkChrome > 0 || isDark();
  void appearance.set({ mode, dark }).catch(() => { /* Older shells still render the web theme. */ });
}

function apply(systemDark?: boolean) {
  if (resolveTheme) resolveTheme(systemDark, mode);
  else {
    // The standalone mock preview has no app bootstrap script.
    const dark = mode === 'dark' || (mode === 'system' && (systemDark ?? matchMedia('(prefers-color-scheme: dark)').matches));
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  }
  syncChrome();
  listeners.forEach(notify => notify());
  return mode;
}

if (typeof window !== 'undefined') {
  window.__relayTheme = apply;
  window.matchMedia?.('(prefers-color-scheme: dark)').addEventListener('change', event => {
    if (mode === 'system') apply(event.matches);
  });
  syncChrome();
}

export function getThemeMode() {
  return mode;
}

export function setThemeMode(next: ThemeMode) {
  mode = next;
  try { localStorage.setItem('agentrelay.theme', mode); } catch { /* Keep the in-memory choice. */ }
  apply();
}

function subscribe(notify: () => void) {
  listeners.add(notify);
  return () => { listeners.delete(notify); };
}

export function useThemeMode() {
  return useSyncExternalStore(subscribe, getThemeMode, getThemeMode);
}

export function useIsDark() {
  return useSyncExternalStore(subscribe, isDark, () => true);
}

export function toggleTheme() {
  setThemeMode(isDark() ? 'light' : 'dark');
}

export function useDarkChrome(active = true) {
  useLayoutEffect(() => {
    if (!active) return;
    if (++darkChrome === 1) syncChrome();
    return () => {
      if (--darkChrome === 0) syncChrome();
    };
  }, [active]);
}
