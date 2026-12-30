import type { GatewayState } from '../gateway';
import type { AgentId, LinkDisplay, LinkInfo, ThreadSummaryModel } from './types';

export type AgentLinkState = 'ready' | 'checking' | 'discovering' | 'starting' | 'restarting'
  | 'offline' | 'error' | 'login' | 'proxy' | 'isolation' | 'incompatible' | 'disabled';
export interface AgentLink { state: AgentLinkState; label?: string }
export interface AgentActivity {
  running: number;
  waiting: number;
  background?: number;
  staleBackground?: number;
  partial?: boolean;
}
export interface GlobalActivityOverview {
  conversationCount?: number;
  runningCount?: number;
  waitingCount?: number;
  backgroundCount?: number;
  staleBackgroundCount?: number;
  activityVersion?: string;
}
export type ActivityState = 'running' | 'background' | 'waiting' | 'stale' | 'idle';
type LinkLight = { state: 'connected' | 'connecting' | 'offline' | 'disabled'; label: string };
type ActivityLight = {
  state: ActivityState;
  label: string;
  shortLabel?: string;
  compactLabel?: string;
  count?: number;
  compound?: boolean;
};

const providerLights: Record<AgentLinkState, LinkLight> = {
  ready: { state: 'connected', label: '已连接' },
  checking: { state: 'connecting', label: '正在检查' },
  starting: { state: 'connecting', label: '正在启动' },
  restarting: { state: 'connecting', label: '正在重启' },
  discovering: { state: 'connecting', label: '正在发现对话' },
  offline: { state: 'offline', label: '桌面离线' },
  error: { state: 'offline', label: '暂时不可用' },
  login: { state: 'offline', label: '需要登录' },
  proxy: { state: 'offline', label: '代理不可用' },
  isolation: { state: 'offline', label: '未隔离' },
  incompatible: { state: 'offline', label: '网关待升级' },
  disabled: { state: 'disabled', label: '暂未接入' },
};

const gatewayLights: Record<Exclude<LinkDisplay, 'connected'>, LinkLight> = {
  restoring: { state: 'connecting', label: '正在恢复连接' },
  connecting: { state: 'connecting', label: '连接中' },
  reconnecting: { state: 'connecting', label: '重新连接中' },
  offline: { state: 'offline', label: '已断开' },
  unpaired: { state: 'disabled', label: '未配对' },
};

export function isAgentActive(activity: AgentActivity): boolean {
  return activity.running > 0 || (activity.background ?? 0) > 0;
}

export function threadStateText(
  row: Pick<ThreadSummaryModel, 'state' | 'backgroundRunning' | 'backgroundState'>,
): string {
  if (row.state === 'running') return '运行中';
  if (row.state === 'waiting') return '等你处理';
  if (row.state === 'error') return '出错';
  if (row.backgroundRunning || row.backgroundState === 'active') return '后台运行';
  if (row.backgroundState === 'stale') return '上次有后台，待核实';
  return '';
}

export function agentLights(gateway: LinkDisplay, provider: AgentLink, counts: AgentActivity) {
  const base = providerLights[provider.state];
  const link = gateway === 'connected' ? { ...base, label: provider.label ?? base.label } : gatewayLights[gateway];
  const background = counts.background ?? 0;
  const stale = counts.staleBackground ?? 0;
  const activity: ActivityLight | undefined = link.state === 'offline' || link.state === 'disabled'
    ? undefined
    : counts.waiting > 0 && background > 0
      ? {
          state: 'waiting',
          label: `等你处理 ${counts.waiting} · 后台 ${background}`,
          shortLabel: `待处理 ${counts.waiting} · 后台 ${background}`,
          compactLabel: `待${counts.waiting}·后${background}`,
          count: counts.waiting + background,
          compound: true,
        }
    : counts.waiting > 0
      ? { state: 'waiting', label: `等你处理 ${counts.waiting}`, shortLabel: `待处理 ${counts.waiting}`, count: counts.waiting }
    : counts.running > 0 && background > 0
      ? {
          state: 'running',
          label: `前台 ${counts.running} · 后台 ${background}`,
          shortLabel: `前台 ${counts.running} · 后台 ${background}`,
          compactLabel: `前${counts.running}·后${background}`,
          count: counts.running + background,
          compound: true,
        }
    : counts.running > 0
      ? { state: 'running', label: `运行中 ${counts.running}`, shortLabel: `运行 ${counts.running}`, count: counts.running }
    : background > 0
      ? { state: 'background', label: `后台 ${background}`, shortLabel: `后台 ${background}`, count: background }
    : stale > 0
      ? { state: 'stale', label: '上次有后台，待核实', shortLabel: '待核实', compactLabel: '待核实' }
    : counts.partial
      ? { state: 'stale', label: '仅查已加载，待核实', shortLabel: '待核实', compactLabel: '待核实' }
    : { state: 'idle', label: '空闲' };
  return { link, activity };
}

type ActivityThreadInput = Pick<ThreadSummaryModel, 'agent' | 'state'>
  & Partial<Pick<ThreadSummaryModel, 'id' | 'ref' | 'backgroundRunning' | 'backgroundState'>>;
type ActivityRank = 0 | 1 | 2 | 3 | 4; // 0: idle, 1: stale, 2: background, 3: running, 4: waiting

function formatActivity(running: number, waiting: number, background: number, staleBackground: number, partial = false): AgentActivity {
  return {
    running,
    waiting,
    ...(background > 0 ? { background } : {}),
    ...(staleBackground > 0 ? { staleBackground } : {}),
    ...(partial ? { partial: true } : {}),
  };
}

export function countAgentActivity(threads: readonly ActivityThreadInput[]): Record<AgentId, AgentActivity> {
  const bySession = new Map<string, { agent: AgentId; rank: ActivityRank }>();
  for (let index = 0; index < threads.length; index++) {
    const row = threads[index]!;
    const rawId = row.ref?.conversationId ?? row.id;
    const scope = row.ref?.scope ?? '';
    const gatewayOrigin = row.ref?.gateway ?? '';
    const key = rawId
      ? `${row.agent}\0gw:${gatewayOrigin}\0scope:${scope}\0id:${rawId.toLowerCase()}`
      : `${row.agent}\0idx:${index}`;
    let rank: ActivityRank = 0;
    if (row.state === 'waiting') rank = 4;
    else if (row.state === 'running') rank = 3;
    else if (row.backgroundRunning === true || row.backgroundState === 'active') rank = 2;
    else if (row.backgroundState === 'stale') rank = 1;
    const prev = bySession.get(key);
    if (!prev || rank > prev.rank) bySession.set(key, { agent: row.agent, rank });
  }
  const totals: Record<AgentId, { running: number; waiting: number; background: number; staleBackground: number }> = {
    codex: { running: 0, waiting: 0, background: 0, staleBackground: 0 },
    antigravity: { running: 0, waiting: 0, background: 0, staleBackground: 0 },
    claude: { running: 0, waiting: 0, background: 0, staleBackground: 0 },
  };
  for (const { agent, rank } of bySession.values()) {
    if (rank === 4) totals[agent].waiting++;
    else if (rank === 3) totals[agent].running++;
    else if (rank === 2) totals[agent].background++;
    else if (rank === 1) totals[agent].staleBackground++;
  }
  return {
    codex: formatActivity(totals.codex.running, totals.codex.waiting, totals.codex.background, totals.codex.staleBackground),
    antigravity: formatActivity(totals.antigravity.running, totals.antigravity.waiting, totals.antigravity.background, totals.antigravity.staleBackground),
    claude: formatActivity(totals.claude.running, totals.claude.waiting, totals.claude.background, totals.claude.staleBackground),
  };
}

const EMPTY_ACTIVITY_VERSION = '0000000000000000';

function hashActivityEntries(entries: ReadonlyArray<readonly [string, number]>): string {
  if (entries.length === 0) return EMPTY_ACTIVITY_VERSION;
  const sorted = [...entries].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  let h1 = 0x811c9dc5;
  let h2 = 0x811c9dc5 ^ 0x9e3779b9;
  for (const [id, bucket] of sorted) {
    const token = `${id}:${bucket}\n`;
    for (let i = 0; i < token.length; i++) {
      const code = token.charCodeAt(i);
      h1 ^= code;
      h1 = Math.imul(h1, 0x01000193);
      h2 ^= code;
      h2 = Math.imul(h2, 0x85ebca6b);
    }
  }
  return (h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0');
}

export function computeAgentActivityVersion(
  threads: readonly ActivityThreadInput[],
  agent: AgentId,
): string {
  const bySession = new Map<string, ActivityRank>();
  for (const row of threads) {
    if (row.agent !== agent) continue;
    const rawId = row.ref?.conversationId ?? row.id;
    if (!rawId) continue;
    const id = rawId.toLowerCase();
    let rank: ActivityRank = 0;
    if (row.state === 'waiting') rank = 4;
    else if (row.state === 'running') rank = 3;
    else if (row.backgroundRunning === true || row.backgroundState === 'active') rank = 2;
    else if (row.backgroundState === 'stale') rank = 1;
    const previous = bySession.get(id) ?? 0;
    if (rank > previous) bySession.set(id, rank);
  }
  const entries: Array<[string, ActivityRank]> = [];
  for (const [id, rank] of bySession) {
    if (rank > 0) entries.push([id, rank]);
  }
  return hashActivityEntries(entries);
}

function hasOverviewCounts(overview: GlobalActivityOverview | undefined): overview is GlobalActivityOverview {
  if (!overview) return false;
  return typeof overview.runningCount === 'number'
    || typeof overview.waitingCount === 'number'
    || typeof overview.backgroundCount === 'number'
    || typeof overview.staleBackgroundCount === 'number';
}

export function legacyGatewayNeedsActivityRefresh(
  loaded: AgentActivity,
  overview: GlobalActivityOverview | undefined,
): boolean {
  if (hasOverviewCounts(overview)) return false;
  return loaded.running > 0 || loaded.waiting > 0 || (loaded.background ?? 0) > 0;
}

export function overviewNeedsListRefresh(
  loaded: AgentActivity,
  overview: GlobalActivityOverview | undefined,
  options?: {
    incomplete?: boolean;
    loadedCount?: number;
    previousOverview?: GlobalActivityOverview;
    loadedActivityVersion?: string;
  },
): boolean {
  if (!hasOverviewCounts(overview)) return false;
  const serverRunning = Math.max(0, overview.runningCount ?? 0);
  const serverWaiting = Math.max(0, overview.waitingCount ?? 0);
  const serverBackground = Math.max(0, overview.backgroundCount ?? 0);
  const serverStale = Math.max(0, overview.staleBackgroundCount ?? 0);
  const loadedBackground = loaded.background ?? 0;
  const loadedStale = loaded.staleBackground ?? 0;
  const incomplete = Boolean(
    options?.incomplete
    || (typeof overview.conversationCount === 'number'
      && typeof options?.loadedCount === 'number'
      && options.loadedCount < overview.conversationCount),
  );
  const serverVersion = typeof overview.activityVersion === 'string' && overview.activityVersion
    ? overview.activityVersion
    : undefined;
  if (serverVersion) {
    const prevVersion = typeof options?.previousOverview?.activityVersion === 'string' && options.previousOverview.activityVersion
      ? options.previousOverview.activityVersion
      : undefined;
    if (prevVersion && prevVersion !== serverVersion) return true;
    if (!incomplete && options?.loadedActivityVersion && options.loadedActivityVersion !== serverVersion) {
      return true;
    }
  }
  if (!incomplete) {
    return loaded.running !== serverRunning
      || loaded.waiting !== serverWaiting
      || loadedBackground !== serverBackground
      || loadedStale !== serverStale
      || (typeof overview.conversationCount === 'number'
        && typeof options?.loadedCount === 'number'
        && options.loadedCount !== overview.conversationCount);
  }
  // Paginated list: any loaded bucket exceeding the server global total is a definite contradiction
  // (missed conversation/changed on a loaded row). Also refresh once if server counts decreased
  // compared to the previously synchronized overview while loaded rows still carry active markers.
  if (loaded.running > serverRunning
    || loaded.waiting > serverWaiting
    || loadedBackground > serverBackground
    || loadedStale > serverStale) {
    return true;
  }
  const loadedTotal = loaded.running + loaded.waiting + loadedBackground + loadedStale;
  const serverTotal = serverRunning + serverWaiting + serverBackground + serverStale;
  if (loadedTotal > serverTotal) return true;
  if (typeof overview.conversationCount === 'number' && loadedTotal > overview.conversationCount) return true;
  const prev = options?.previousOverview;
  if (hasOverviewCounts(prev) && loadedTotal > 0) {
    if (serverRunning < (prev.runningCount ?? 0)
      || serverWaiting < (prev.waitingCount ?? 0)
      || serverBackground < (prev.backgroundCount ?? 0)
      || serverStale < (prev.staleBackgroundCount ?? 0)) {
      return true;
    }
  }
  return false;
}

export function reconcileAgentActivity(
  loaded: AgentActivity,
  overview?: GlobalActivityOverview,
  options?: {
    incomplete?: boolean;
    baseline?: AgentActivity;
    loadedCount?: number;
    /** True ONLY when a newer local WS delta without global `activity` mutated loaded rows after `overview`. */
    preferLoaded?: boolean;
  },
): AgentActivity {
  const incomplete = Boolean(
    options?.incomplete
    || (typeof overview?.conversationCount === 'number'
      && typeof options?.loadedCount === 'number'
      && options.loadedCount < overview.conversationCount),
  );
  if (hasOverviewCounts(overview)) {
    const serverRunning = Math.max(0, overview.runningCount ?? 0);
    const serverWaiting = Math.max(0, overview.waitingCount ?? 0);
    const serverBackground = Math.max(0, overview.backgroundCount ?? 0);
    const serverStale = Math.max(0, overview.staleBackgroundCount ?? 0);
    const loadedBackground = loaded.background ?? 0;
    const loadedStale = loaded.staleBackground ?? 0;

    if (options?.preferLoaded) {
      if (!incomplete) {
        return formatActivity(loaded.running, loaded.waiting, loadedBackground, loadedStale);
      }
      if (options.baseline) {
        const base = options.baseline;
        const unloadedRunning = Math.max(0, serverRunning - base.running);
        const unloadedWaiting = Math.max(0, serverWaiting - base.waiting);
        const unloadedBackground = Math.max(0, serverBackground - (base.background ?? 0));
        const unloadedStale = Math.max(0, serverStale - (base.staleBackground ?? 0));
        let running = loaded.running + unloadedRunning;
        let waiting = loaded.waiting + unloadedWaiting;
        let background = loadedBackground + unloadedBackground;
        let staleBackground = loadedStale + unloadedStale;
        // Never allow mutually exclusive combined buckets to exceed known total session count.
        if (typeof overview.conversationCount === 'number') {
          const cap = Math.max(0, overview.conversationCount);
          const overflow = running + waiting + background + staleBackground - cap;
          if (overflow > 0) {
            let trim = overflow;
            const cutStale = Math.min(trim, staleBackground); staleBackground -= cutStale; trim -= cutStale;
            const cutBg = Math.min(trim, background); background -= cutBg; trim -= cutBg;
            const cutRun = Math.min(trim, running); running -= cutRun; trim -= cutRun;
            const cutWait = Math.min(trim, waiting); waiting -= cutWait;
          }
        }
        return formatActivity(running, waiting, background, staleBackground);
      }
    }

    // Authoritative server-side global overview (deduped across all pages by session ID).
    // Directly supersedes stale loaded counts on dropped events (1 -> 0, bg -> fg, etc.)
    // so mutually exclusive counts never exceed actual session count.
    return formatActivity(serverRunning, serverWaiting, serverBackground, serverStale);
  }
  const hasAnyLoaded = loaded.running > 0 || loaded.waiting > 0 || (loaded.background ?? 0) > 0 || (loaded.staleBackground ?? 0) > 0;
  return formatActivity(loaded.running, loaded.waiting, loaded.background ?? 0, loaded.staleBackground ?? 0, incomplete && !hasAnyLoaded);
}

export function claudeOfflineLink(message?: string): AgentLink {
  if (message && /代理不可用|proxy_unavailable/i.test(message)) return { state: 'proxy' };
  if (message && /网络隔离|claude_isolation_required/i.test(message)) return { state: 'isolation' };
  if (message && /未登录|需要登录|请先登录|登录已失效/.test(message)) return { state: 'login' };
  return { state: 'offline', label: 'CLI 未就绪' };
}

export function linkFrom(state: GatewayState): LinkInfo {
  const via = state.route === 'lan' || state.routeKind === 'lan' ? '局域网'
    : state.route === 'tailscale' || state.routeKind === 'tailscale' ? 'Tailscale'
    : state.route === 'relay' || state.route === '自建中继' || state.routeKind === 'relay' ? '自建中继'
    : undefined;
  return {
    phase: state.phase,
    computer: state.name,
    via,
    ...(state.routeMode ? { routeMode: state.routeMode } : {}),
    ...(state.accessNotice ? { accessNotice: state.accessNotice } : {}),
    ...(state.routePolicy ? { routePolicy: state.routePolicy } : {}),
    ...(state.cellularStatus ? { cellularStatus: state.cellularStatus } : {}),
    needsLanPairing: state.needsLanPairing,
    ...(state.noAvailableRoutes !== undefined ? { noAvailableRoutes: state.noAvailableRoutes } : {}),
    ...(state.quarantinedRelayCount !== undefined ? { quarantinedRelayCount: state.quarantinedRelayCount } : {}),
    lanMismatch: state.lanMismatch,
    phoneIp: state.phoneIp,
    savedLanHosts: state.savedLanHosts,
  };
}

export interface AgentAvailabilityInput {
  codexRows: readonly unknown[];
  agRows: readonly unknown[];
  claudeRows: readonly unknown[];
  agIncompatible?: boolean;
  agCanList?: boolean;
  claudeCanList?: boolean;
}

export function computeAgentAvailability(
  display: LinkDisplay,
  { codexRows, agRows, claudeRows, agIncompatible = false, agCanList = false, claudeCanList = false }: AgentAvailabilityInput,
): Record<AgentId, boolean> {
  const gatewayActive = display === 'connected' || display === 'reconnecting';
  return {
    codex: gatewayActive || (display === 'connecting' && codexRows.length > 0),
    antigravity: (gatewayActive || (display === 'connecting' && agRows.length > 0)) && !agIncompatible && Boolean(agCanList),
    claude: (gatewayActive || (display === 'connecting' && claudeRows.length > 0)) && Boolean(claudeCanList),
  };
}
