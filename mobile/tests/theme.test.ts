import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { expect, it, onTestFinished, vi } from 'vitest';

const read = (file: string) => readFileSync(new URL('../' + file, import.meta.url), 'utf8');
const css = read('src/ui/theme.css');
const html = read('index.html');
const native = read('android/app/src/main/java/local/deskduo/app/MainActivity.java');
const bootstrap = html.match(/<script>([\s\S]*?)<\/script>/)![1];

function tokens(selector: string) {
  const block = css.split(selector + ' {')[1].split('}')[0];
  return Object.fromEntries(Array.from(block.matchAll(/--([\w-]+):\s*([^;]+);/g), m => [m[1], m[2]]));
}
const dark = tokens(':root, [data-theme="dark"]');
const light = tokens('[data-theme="light"]');

it('fully resets theme variables inside dark portals and stages', () => {
  expect(Object.keys(light).sort()).toEqual(Object.keys(dark).sort());
  expect(css).toMatch(/:root, \[data-theme="dark"\]\s*\{\s*color-scheme: dark;/);
  expect(css).toMatch(/\[data-theme="light"\]\s*\{\s*color-scheme: light;/);
  expect(read('src/main.tsx').trimStart()).toMatch(/^import '\.\/ui\/theme\.css'/);
  for (const file of ['ButlerView', 'ImageViewer']) {
    const source = read('src/ui/' + file + '.tsx');
    expect(source).toContain('data-theme="dark"');
    expect(source).toContain('useDarkChrome()');
  }
  // The stage is lazy-loaded, but the entry card is visible on the first render.
  expect(read('src/ui/Workbench.tsx')).toContain("import './butler.css'");
  expect(read('src/ui/HistoryImage.tsx')).not.toContain('data-theme="dark"');
});

it('keeps component colors in the theme except for fixed contrast surfaces', () => {
  for (const file of ['ui', 'chat', 'usage', 'history-media', 'butler']) {
    let source = read('src/ui/' + file + '.css');
    if (file === 'butler') source = source.split('.dd-amadeus-root {')[0];
    for (const [, selector, body] of source.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      let rule = body;
      if (selector.includes('::backdrop')) rule = rule.replace('var(--scrim, rgb(0 0 0 / .5))', '');
      if (selector.includes('.dd-pair-logo')) rule = rule.replace('background: #0f1013;', '');
      if (selector.includes('.image-thumbnail-label')) rule = rule.replace('background: rgba(16,17,22,.78); color: #fff;', '');
      if (/background: [^;]*var\(--(?:accent-2|bad-solid)\)/.test(rule)) {
        rule = rule.replace(/\bcolor: #(?:fff|ffffff);/g, '');
      }
      expect(rule, file + ': ' + selector).not.toMatch(/#[a-f\d]{3,8}\b|rgba?\(/i);
    }
  }
});

// Composite each layer in sRGB before linearizing the visible RGB for WCAG.
function over(color: string, base: number[] = []) {
  if (/^#[\da-f]{6}$/i.test(color)) return color.slice(1).match(/../g)!.map(v => parseInt(v, 16));
  if (!color.startsWith('rgba(') || base.length !== 3) throw Error('Unexpected color ' + color);
  const [r, g, b, a] = color.slice(5, -1).split(',').map(Number);
  return [r, g, b].map((n, i) => n * a + base[i] * (1 - a));
}
function luminance(rgb: number[]) {
  const [r, g, b] = rgb.map(v => v / 255).map(v => v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4);
  return .2126 * r + .7152 * g + .0722 * b;
}
function contrast(fg: number[], bg: number[]) {
  const a = luminance(fg), b = luminance(bg);
  return (Math.max(a, b) + .05) / (Math.min(a, b) + .05);
}

for (const [name, theme] of Object.entries({ dark, light })) {
  it(name + ' text, buttons, dots and chart keys meet contrast thresholds', () => {
    const colors = { ...theme, white: '#ffffff' } as Record<string, string>;
    const minima = { text: Infinity, dot: Infinity, category: Infinity };
    function check(kind: keyof typeof minima, ink: string, ...layers: string[]) {
      const background = layers.reduce<number[]>((base, key) => over(colors[key], base), []);
      const ratio = contrast(over(colors[ink], background), background);
      minima[kind] = Math.min(minima[kind], ratio);
      expect(ratio, ink + ' on ' + layers.join(' + ')).toBeGreaterThanOrEqual(kind === 'text' ? 4.5 : 3);
    }
    for (const surface of ['bg', 'surface', 'surface-2', 'drawer-bg']) {
      for (const ink of ['text', 'prose', 'strong', 'muted', 'dim', 'icon', 'link', 'warn', 'bad']) check('text', ink, surface);
      for (const tone of ['accent', 'good', 'warn', 'bad', 'interrupt']) check('text', tone + '-ink', surface, tone + '-soft');
      for (const tone of ['good', 'warn', 'bad']) {
        check('dot', 'dot-' + tone, surface);
        if (tone === 'bad') continue;
        // Running and waiting badges can put a translucent halo over a matching tint.
        check('dot', 'dot-' + tone, surface, tone + '-soft');
        check('dot', 'dot-' + tone, surface, tone + '-soft', tone + '-soft');
      }
    }
    for (const ink of ['text', 'muted', 'link', 'good-ink', 'warn-ink', 'bad-ink']) check('text', ink, 'user-bg');
    for (const ink of ['text', 'muted', 'link']) check('text', ink, 'surface-3');
    for (const fill of ['accent-top', 'accent-2', 'bad-solid']) check('text', 'white', fill);
    for (const ink of ['muted', 'good', 'bad']) check('text', ink, 'bg', 'code-bg', 'code-head');
    check('text', 'prose', 'bg', 'code-bg');
    check('text', 'warn-ink', 'approval-bg');
    check('text', 'banner-cta-ink', 'banner-cta');
    check('text', 'violet', 'surface');
    const palette = Array.from({ length: 6 }, (_, i) => 'cat-' + (i + 1));
    expect(new Set(palette.map(key => colors[key])).size).toBe(6);
    for (const key of palette) check('category', key, 'surface');
    console.info(name, minima);
  });
}

it('uses the same canvas before React, in CSS and on Android, even with blocked storage', () => {
  const meta = { content: '' };
  const dataset = { theme: '' };
  const document = { documentElement: { dataset }, querySelector: () => meta };
  for (const value of ['dark', 'light', 'system', 'invalid', null, undefined]) {
    for (const matches of [false, true]) {
      const localStorage = { getItem(key: string) {
        if (key !== 'agentrelay.theme' || value === undefined) throw Error();
        return value;
      } };
      runInNewContext(bootstrap, { window: {}, document, localStorage, matchMedia: () => ({ matches }) });
      const day = value === 'light' || (value === 'system' && !matches);
      const canvas = day ? '#eee5eb' : '#0b0b0e';
      expect(dataset.theme).toBe(day ? 'light' : 'dark');
      expect(meta.content).toBe(canvas);
      expect((day ? light : dark).bg).toBe(canvas);
      expect(native).toContain(dataset.theme.toUpperCase() + '_BG_COLOR = Color.parseColor("' + canvas.toUpperCase() + '")');
      expect(html).toContain((day ? 'html[data-theme=light]' : 'html') + '{background:' + canvas);
    }
  }
});

async function mountTheme() {
  vi.resetModules();
  const set = vi.fn().mockResolvedValue(undefined);
  const changes = new EventTarget();
  const matchMedia = () => Object.assign(changes, { matches: false });
  const storage = { getItem: () => 'light', setItem: vi.fn() };
  const window = { matchMedia } as any;
  const document = { documentElement: { dataset: { theme: '' } }, querySelector: () => ({}) };
  const cleanup: Function[] = [];
  const notify = vi.fn();
  vi.doMock('react', () => ({
    useLayoutEffect: (effect: Function) => cleanup.push(effect()),
    useSyncExternalStore(subscribe: (listener: () => void) => () => void, snapshot: () => boolean) {
      cleanup.push(subscribe(() => notify(snapshot())));
      return snapshot();
    },
  }));
  vi.doMock('@capacitor/core', () => ({ Capacitor: { isNativePlatform: () => true }, registerPlugin: () => ({ set }) }));
  vi.stubGlobal('window', window);
  vi.stubGlobal('document', document);
  vi.stubGlobal('localStorage', storage);
  onTestFinished(() => {
    cleanup.reverse().forEach(dispose => dispose());
    vi.unstubAllGlobals();
    vi.doUnmock('react');
    vi.doUnmock('@capacitor/core');
  });
  runInNewContext(bootstrap, { window, document, localStorage: storage, matchMedia });
  const theme = await import('../src/theme');
  return { theme, set, storage, changes, window, document, cleanup, notify };
}

it('restores the current system color only after the last dark overlay closes', async () => {
  const { theme, set, storage, changes, window, document, cleanup } = await mountTheme();
  expect(theme.getThemeMode()).toBe('light');
  expect(set).toHaveBeenLastCalledWith({ mode: 'light', dark: false });
  theme.setThemeMode('system');
  expect(storage.setItem).toHaveBeenCalledWith('agentrelay.theme', 'system');
  changes.dispatchEvent(Object.assign(new Event('change'), { matches: true }));
  expect(document.documentElement.dataset.theme).toBe('dark');
  theme.useDarkChrome();
  theme.useDarkChrome();
  window.__relayTheme(false);
  expect(document.documentElement.dataset.theme).toBe('light');
  cleanup.pop()!();
  expect(set).toHaveBeenLastCalledWith({ mode: 'system', dark: true });
  cleanup.pop()!();
  expect(set).toHaveBeenLastCalledWith({ mode: 'system', dark: false });
  theme.setThemeMode('dark');
  changes.dispatchEvent(Object.assign(new Event('change'), { matches: false }));
  expect(document.documentElement.dataset.theme).toBe('dark');
});

it('saves the opposite of the displayed system theme and keeps toggling in manual mode', async () => {
  const { theme, set, storage, window } = await mountTheme();
  for (const systemDark of [true, false]) {
    theme.setThemeMode('system');
    window.__relayTheme(systemDark);
    for (const dark of [!systemDark, systemDark]) {
      theme.toggleTheme();
      const mode = dark ? 'dark' : 'light';
      expect(theme.getThemeMode()).toBe(mode);
      expect(storage.setItem).toHaveBeenLastCalledWith('agentrelay.theme', mode);
      expect(set).toHaveBeenLastCalledWith({ mode, dark });
    }
  }
});

it('updates the toggle on media and Android changes and ignores system changes in manual mode', async () => {
  const { theme, changes, window, notify } = await mountTheme();
  theme.setThemeMode('system');
  expect(theme.useIsDark()).toBe(false);
  changes.dispatchEvent(Object.assign(new Event('change'), { matches: true }));
  expect(theme.getThemeMode()).toBe('system');
  expect(notify.mock.calls).toEqual([[true]]);
  window.__relayTheme(false);
  theme.toggleTheme();
  changes.dispatchEvent(Object.assign(new Event('change'), { matches: false }));
  expect(notify.mock.calls).toEqual([[true], [false], [true]]);
});
