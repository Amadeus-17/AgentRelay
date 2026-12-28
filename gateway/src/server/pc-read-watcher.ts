import { execFile, spawn, type ChildProcessByStdio } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { promisify } from 'node:util';
import type { RecentNotification } from '../shared/protocol.js';

const execFileAsync = promisify(execFile);

export interface CodexDesktopActive {
  title?: string;
  codexThreadId?: string;
  chatgptId?: string;
}

export interface ForegroundDesktopState {
  processName: string;
  windowTitle: string;
  codexActiveTitle?: string;
  codexActiveThreadId?: string;
  chatgptActiveId?: string;
  claudeActiveTitle?: string;
  /** Milliseconds since the last keyboard/mouse input on Windows (`GetLastInputInfo`). */
  idleMs?: number;
}

export interface AntigravitySideLookup {
  /** Maps side conversation ID -> parent conversation ID. */
  parentBySide: Map<string, string>;
  /** Maps conversation ID -> title (from catalog.json). */
  titleById: Map<string, string>;
}

export function normalizeDesktopTitle(value: string): string {
  return value
    .replace(/^\(\d+\)\s*/, '')
    .replace(/^侧边\s*·\s*/, '')
    .replace(/\s*[—–-]\s*(?:Antigravity|Codex|ChatGPT|Claude)\s*$/i, '')
    .replace(/\.{3}$|…$/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function titleSegments(rawTitle: string): { full: string; primary: string; truncated: boolean } {
  const trimmed = rawTitle.trim();
  const truncated = /(?:\.{3}|…)$/.test(trimmed);
  const full = normalizeDesktopTitle(trimmed);
  // Antigravity window titles look like "(3) 多Agent会话进展总结 - Outsid..." or "测试 - Outside Workspace".
  // Extract the leading segment before " - " / " — " / " – " as the conversation title candidate.
  const withoutBadge = trimmed
    .replace(/^\(\d+\)\s*/, '')
    .replace(/^侧边\s*·\s*/, '')
    .replace(/\s*[—–-]\s*(?:Antigravity|Codex|ChatGPT|Claude)\s*$/i, '');
  const sepIndex = withoutBadge.search(/\s+[—–-]\s+/);
  const primary = sepIndex > 0 ? normalizeDesktopTitle(withoutBadge.slice(0, sepIndex)) : full;
  return { full, primary, truncated };
}

export function matchesDesktopTitle(activeTitle: string, candidateTitle: string): boolean {
  const { full: activeFull, primary: activePrimary, truncated } = titleSegments(activeTitle);
  const candidate = normalizeDesktopTitle(candidateTitle);
  if (candidate.length < 2) return false;
  for (const active of new Set([activeFull, activePrimary])) {
    if (active.length < 2) continue;
    if (active === candidate) return true;
    // Windows taskbar/Electron title bars truncate long titles with "..." or "…".
    const minPrefix = Math.min(active.length, candidate.length);
    const threshold = truncated ? 4 : 8;
    if (minPrefix >= threshold && (candidate.startsWith(active) || active.startsWith(candidate))) return true;
  }
  return false;
}

// Persistent lightweight PowerShell helper compiled once per active-unread window.
// Emits Base64-encoded UTF-8 JSON per line so Chinese titles are immune to Windows CP936/GBK.
const persistentFgScript = `
$ErrorActionPreference = 'SilentlyContinue'
Add-Type @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public class AgFgHost {
  [StructLayout(LayoutKind.Sequential)]
  public struct LASTINPUTINFO {
    public uint cbSize;
    public uint dwTime;
  }
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] public static extern bool GetLastInputInfo(ref LASTINPUTINFO plii);
}
"@
[Console]::OutputEncoding = [System.Text.Encoding]::ASCII
$utf8 = New-Object System.Text.UTF8Encoding($false)
$sb = New-Object System.Text.StringBuilder 512
while (($line = [Console]::In.ReadLine()) -ne $null) {
  if ($line -eq 'EXIT') { break }
  $h = [AgFgHost]::GetForegroundWindow()
  if ($h -eq [IntPtr]::Zero) {
    $json = '{}'
  } else {
    [void]$sb.Clear()
    [void][AgFgHost]::GetWindowText($h, $sb, 512)
    [uint32]$p = 0
    [void][AgFgHost]::GetWindowThreadProcessId($h, [ref]$p)
    $name = try { (Get-Process -Id $p -ErrorAction Stop).ProcessName } catch { '' }
    $lii = New-Object AgFgHost+LASTINPUTINFO
    $lii.cbSize = [uint32][System.Runtime.InteropServices.Marshal]::SizeOf($lii)
    $idle = -1
    if ([AgFgHost]::GetLastInputInfo([ref]$lii)) {
      $tick = [uint32]([Environment]::TickCount -band 0xFFFFFFFF)
      $idle = [int64](($tick - $lii.dwTime) -band 0xFFFFFFFF)
    }
    $obj = @{ processName = $name; windowTitle = $sb.ToString() }
    if ($idle -ge 0) { $obj.idleMs = $idle }
    $json = $obj | ConvertTo-Json -Compress
  }
  [Console]::Out.WriteLine([Convert]::ToBase64String($utf8.GetBytes($json)))
  [Console]::Out.Flush()
}
`;

export function createWindowsForegroundWorker(idleExitMs = 60_000) {
  let child: ChildProcessByStdio<Writable, Readable, null> | null = null;
  let buffer = '';
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let pending: { resolve: (value: { processName?: string; windowTitle?: string; idleMs?: number } | null) => void; timer: ReturnType<typeof setTimeout> } | null = null;

  function kill() {
    if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
    if (pending) {
      clearTimeout(pending.timer);
      const p = pending;
      pending = null;
      p.resolve(null);
    }
    if (child) {
      const proc = child;
      child = null;
      try { proc.stdin.end('EXIT\n'); } catch { /* ignore */ }
      try { proc.kill(); } catch { /* ignore */ }
    }
    buffer = '';
  }

  function resetIdle() {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(kill, idleExitMs);
    idleTimer.unref();
  }

  function ensureStarted(): ChildProcessByStdio<Writable, Readable, null> | null {
    if (child && !child.killed && child.exitCode === null) return child;
    buffer = '';
    const encoded = Buffer.from(persistentFgScript, 'utf16le').toString('base64');
    const proc = spawn('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded,
    ], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    child = proc;
    proc.stdout.setEncoding('ascii');
    proc.stdout.on('data', (chunk: string) => {
      if (child !== proc) return;
      buffer += chunk;
      let nl = buffer.indexOf('\n');
      while (nl >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        nl = buffer.indexOf('\n');
        if (!line || !pending) continue;
        const p = pending;
        pending = null;
        clearTimeout(p.timer);
        try {
          const decoded = Buffer.from(line, 'base64').toString('utf8');
          p.resolve(JSON.parse(decoded));
        } catch {
          p.resolve(null);
        }
      }
    });
    proc.on('exit', () => {
      if (child === proc) kill();
    });
    proc.on('error', () => {
      if (child === proc) kill();
    });
    return proc;
  }

  async function query(timeoutMs = 3500): Promise<{ processName?: string; windowTitle?: string; idleMs?: number } | null> {
    if (process.platform !== 'win32') return null;
    if (pending) return null;
    const proc = ensureStarted();
    if (!proc) return null;
    resetIdle();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (pending?.timer === timer) {
          kill();
        }
      }, timeoutMs);
      timer.unref();
      pending = { resolve, timer };
      try {
        proc.stdin.write('POLL\n');
      } catch {
        kill();
      }
    });
  }

  return { query, close: kill };
}

function createAntigravitySideLookupReader() {
  let appStorageMtime = -1;
  let catalogMtime = -1;
  let parentBySide = new Map<string, string>();
  let titleById = new Map<string, string>();

  async function read(): Promise<AntigravitySideLookup> {
    const appData = process.env.APPDATA;
    const localAppData = process.env.LOCALAPPDATA;
    if (appData) {
      const storagePath = path.join(appData, 'Antigravity', 'app_storage.json');
      try {
        const st = await stat(storagePath);
        if (st.mtimeMs !== appStorageMtime) {
          const next = new Map<string, string>();
          const raw = JSON.parse(await readFile(storagePath, 'utf8')) as Record<string, unknown>;
          const auxRaw = raw['aux-pane-v2-session'];
          const aux = typeof auxRaw === 'string' ? JSON.parse(auxRaw) : auxRaw;
          const panes = aux && typeof aux === 'object' ? (aux as { conversationPanes?: Record<string, { tabs?: Array<{ content?: { sideQuestionView?: { cascadeId?: string; parentCascadeId?: string } } }> }> }).conversationPanes : undefined;
          if (panes && typeof panes === 'object') {
            for (const [parentKey, pane] of Object.entries(panes)) {
              for (const tab of pane?.tabs ?? []) {
                const view = tab?.content?.sideQuestionView;
                const sideId = typeof view?.cascadeId === 'string' ? view.cascadeId.toLowerCase() : '';
                const parentId = typeof view?.parentCascadeId === 'string' ? view.parentCascadeId.toLowerCase() : parentKey.toLowerCase();
                if (sideId && parentId) next.set(sideId, parentId);
              }
            }
          }
          parentBySide = next;
          appStorageMtime = st.mtimeMs;
        }
      } catch { /* Antigravity app_storage optional */ }
    }
    if (localAppData) {
      const catalogPath = path.join(localAppData, 'DeskDuo', 'AntigravityBridge', 'catalog.json');
      try {
        const st = await stat(catalogPath);
        if (st.mtimeMs !== catalogMtime) {
          const next = new Map<string, string>();
          const raw = JSON.parse(await readFile(catalogPath, 'utf8')) as { items?: Array<{ id?: string; title?: string }> };
          for (const item of raw.items ?? []) {
            if (typeof item.id === 'string' && typeof item.title === 'string' && item.title.trim()) {
              next.set(item.id.toLowerCase(), item.title.trim());
            }
          }
          titleById = next;
          catalogMtime = st.mtimeMs;
        }
      } catch { /* catalog.json optional */ }
    }
    return { parentBySide, titleById };
  }

  return read;
}

async function readWslActiveWindowTitle(): Promise<string | undefined> {
  if (process.platform !== 'win32') return undefined;
  const distro = process.env.DESKDUO_CLAUDE_WSL_DISTRO || 'Decodo-WSL';
  try {
    const cmd = 'D=$(ls /tmp/.X11-unix/ 2>/dev/null | grep -E ^X[0-9]+$ | sort -V | tail -n 1 | sed s/^X/:/); ' +
      'if [ -n "$D" ] && command -v xprop >/dev/null 2>&1; then ' +
      'ID=$(DISPLAY=$D xprop -root _NET_ACTIVE_WINDOW 2>/dev/null | sed s/.*#\\ //); ' +
      'if [ -n "$ID" ] && [ "$ID" != "0x0" ]; then DISPLAY=$D xprop -id "$ID" _NET_WM_NAME 2>/dev/null; fi; fi';
    const { stdout } = await execFileAsync('wsl.exe', ['-d', distro, '-e', 'bash', '-lc', cmd], {
      timeout: 1500, windowsHide: true, maxBuffer: 16 * 1024,
    });
    const m = /_NET_WM_NAME\([^)]+\)\s*=\s*"(.*)"/.exec(stdout.trim());
    return m?.[1]?.trim() || undefined;
  } catch {
    return undefined;
  }
}

export function matchReadConversations(
  state: ForegroundDesktopState,
  unread: RecentNotification[],
  sideLookup?: AntigravitySideLookup,
): Array<{ provider: RecentNotification['provider']; conversationId: string }> {
  const matches: Array<{ provider: RecentNotification['provider']; conversationId: string }> = [];
  const seen = new Set<string>();
  const add = (provider: RecentNotification['provider'], conversationId: string) => {
    const key = provider + ':' + conversationId;
    if (seen.has(key)) return;
    seen.add(key);
    matches.push({ provider, conversationId });
  };

  const proc = state.processName.toLowerCase();
  if (proc.includes('antigravity')) {
    const activeTitle = state.windowTitle;
    const matchedParents = new Set<string>();
    for (const item of unread) {
      if (item.provider !== 'antigravity') continue;
      const sideId = item.conversationId.toLowerCase();
      const parentId = item.parentId?.toLowerCase() ?? sideLookup?.parentBySide.get(sideId);
      const parentTitle = item.parentTitle ?? (parentId ? sideLookup?.titleById.get(parentId) : undefined);
      if (matchesDesktopTitle(activeTitle, item.title) ||
          (parentTitle && matchesDesktopTitle(activeTitle, parentTitle))) {
        add('antigravity', item.conversationId);
        if (parentId) {
          matchedParents.add(parentId);
          add('antigravity', parentId);
        } else {
          matchedParents.add(sideId);
        }
      }
    }
    if (matchedParents.size && sideLookup) {
      for (const item of unread) {
        if (item.provider !== 'antigravity') continue;
        const parentId = item.parentId?.toLowerCase() ?? sideLookup.parentBySide.get(item.conversationId.toLowerCase());
        if (parentId && matchedParents.has(parentId)) add('antigravity', item.conversationId);
      }
    }
  } else if (proc.includes('codex') || proc.includes('chatgpt') || proc === 'electron') {
    const titles = [state.codexActiveTitle, state.windowTitle].filter((v): v is string => Boolean(v && v.trim()));
    for (const item of unread) {
      if (item.provider === 'codex') {
        if (state.codexActiveThreadId) {
          if (state.codexActiveThreadId === item.conversationId) add('codex', item.conversationId);
        } else if (titles.some(activeTitle => matchesDesktopTitle(activeTitle, item.title))) {
          add('codex', item.conversationId);
        }
      } else if (item.provider === 'chatgpt') {
        if (state.chatgptActiveId) {
          if (state.chatgptActiveId === item.conversationId) add('chatgpt', item.conversationId);
        } else if (titles.some(activeTitle => matchesDesktopTitle(activeTitle, item.title))) {
          add('chatgpt', item.conversationId);
        }
      }
    }
  } else if (proc.includes('claude') || proc === 'msrdc' || proc === 'vncviewer') {
    const titles = [state.claudeActiveTitle, state.windowTitle].filter((v): v is string => Boolean(v && v.trim()));
    for (const item of unread) {
      if (item.provider !== 'claude') continue;
      if (titles.some(activeTitle => matchesDesktopTitle(activeTitle, item.title))) {
        add('claude', item.conversationId);
      }
    }
  }
  return matches;
}

export function createPcReadWatcher(options: {
  getUnread: () => RecentNotification[];
  dismiss: (provider: RecentNotification['provider'], conversationId: string) => void;
  probe?: () => Promise<ForegroundDesktopState | null>;
  getCodexActive?: () => Promise<CodexDesktopActive | null>;
  readSideLookup?: () => Promise<AntigravitySideLookup>;
  codexCdpPort?: number;
  intervalMs?: number;
  clock?: () => number;
}) {
  const clock = options.clock ?? Date.now;
  const worker = options.probe ? null : createWindowsForegroundWorker();
  const readSideLookup = options.readSideLookup ?? createAntigravitySideLookupReader();
  const codexCdpPort = options.codexCdpPort ?? 9229;

  async function defaultProbe(unread: RecentNotification[]): Promise<ForegroundDesktopState | null> {
    const raw = await worker!.query();
    if (!raw) return null;
    const processName = typeof raw.processName === 'string' ? raw.processName : '';
    const windowTitle = typeof raw.windowTitle === 'string' ? raw.windowTitle : '';
    const idleMs = typeof raw.idleMs === 'number' && Number.isFinite(raw.idleMs) && raw.idleMs >= 0 ? raw.idleMs : undefined;
    if (!processName && !windowTitle) return null;

    let codexActiveTitle: string | undefined;
    let codexActiveThreadId: string | undefined;
    let chatgptActiveId: string | undefined;
    let claudeActiveTitle: string | undefined;

    if (/^(?:codex|chatgpt|electron)$/i.test(processName) &&
        unread.some(item => item.provider === 'codex' || item.provider === 'chatgpt')) {
      const active = await options.getCodexActive?.().catch(() => null);
      if (active?.title) codexActiveTitle = active.title;
      if (active?.codexThreadId) codexActiveThreadId = active.codexThreadId;
      if (active?.chatgptId) chatgptActiveId = active.chatgptId;
      if (!codexActiveTitle) {
        try {
          const res = await fetch(`http://127.0.0.1:${codexCdpPort}/json/list`, { signal: AbortSignal.timeout(1200) });
          if (res.ok) {
            const targets = await res.json() as Array<{ type?: string; title?: string; url?: string }>;
            const page = targets.find(t => t.type === 'page' && typeof t.url === 'string' && t.url.startsWith('app://') && t.title?.trim());
            if (page?.title) codexActiveTitle = page.title.trim();
          }
        } catch { /* Codex CDP optional */ }
      }
    } else if (/^msrdc$/i.test(processName) && /decodo|wsl|ubuntu/i.test(windowTitle) &&
        unread.some(item => item.provider === 'claude')) {
      claudeActiveTitle = await readWslActiveWindowTitle();
    }

    return {
      processName,
      windowTitle,
      ...(codexActiveTitle ? { codexActiveTitle } : {}),
      ...(codexActiveThreadId ? { codexActiveThreadId } : {}),
      ...(chatgptActiveId ? { chatgptActiveId } : {}),
      ...(claudeActiveTitle ? { claudeActiveTitle } : {}),
      ...(idleMs !== undefined ? { idleMs } : {}),
    };
  }

  const intervalMs = options.intervalMs ?? 1500;
  let running = false;
  let closed = false;
  let hasBaseline = false;
  let lastFocusSignature = '';
  let lastFocusChangedAt = 0;

  async function tick() {
    if (running || closed) return;
    const unread = options.getUnread();
    if (!unread.length) {
      hasBaseline = false;
      lastFocusSignature = '';
      lastFocusChangedAt = 0;
      return;
    }
    running = true;
    try {
      const state = options.probe ? await options.probe() : await defaultProbe(unread);
      if (!state || closed) return;
      const now = clock();
      // Normalize titles so passive unread badge updates like "(2)" -> "(3)" never mimic a user focus switch.
      const focusSig = [
        state.processName.toLowerCase(),
        normalizeDesktopTitle(state.windowTitle),
        normalizeDesktopTitle(state.codexActiveTitle ?? ''),
        state.codexActiveThreadId ?? '',
        state.chatgptActiveId ?? '',
        normalizeDesktopTitle(state.claudeActiveTitle ?? ''),
      ].join('\0');
      if (!hasBaseline) {
        hasBaseline = true;
        lastFocusSignature = focusSig;
      } else if (focusSig !== lastFocusSignature) {
        lastFocusSignature = focusSig;
        lastFocusChangedAt = now;
      }
      // Guard against falsely clearing notifications when the user walked away from an unlocked PC:
      // fail closed when idleMs is unavailable, and require real input AFTER the notification arrived.
      const lastInputAt = state.idleMs === undefined ? undefined : now - state.idleMs;
      const eligible = lastInputAt === undefined
        ? []
        : unread.filter(item =>
            lastInputAt >= item.at + 500 ||
            (lastFocusChangedAt >= item.at && state.idleMs! <= 15_000 && lastInputAt >= item.at - 1_000));
      if (!eligible.length) return;
      const sideLookup = eligible.some(item => item.provider === 'antigravity')
        ? await readSideLookup().catch(() => undefined)
        : undefined;
      for (const hit of matchReadConversations(state, eligible, sideLookup)) {
        options.dismiss(hit.provider, hit.conversationId);
      }
    } catch { /* Never interrupt gateway loop on transient desktop probe errors. */ }
    finally { running = false; }
  }

  const timer = setInterval(() => { void tick(); }, intervalMs).unref();
  return {
    tick,
    close() { closed = true; clearInterval(timer); worker?.close(); },
  };
}
