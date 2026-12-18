import type { GatewayState } from '../gateway';
import type { AgentId, LinkDisplay, LinkInfo, ThreadSummaryModel } from './types';

export type AgentLinkState = 'ready' | 'checking' | 'discovering' | 'starting' | 'restarting'
  | 'offline' | 'error' | 'login' | 'proxy' | 'isolation' | 'incompatible' | 'disabled';
export interface AgentLink { state: AgentLinkState; label?: string }
export interface AgentActivity { running: number; waiting: number }
export type ActivityState = 'running' | 'waiting' | 'idle';
type LinkLight = { state: 'connected' | 'connecting' | 'offline' | 'disabled'; label: string };
type ActivityLight = { state: ActivityState; label: string; shortLabel?: string; count?: number };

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

export function agentLights(gateway: LinkDisplay, provider: AgentLink, counts: AgentActivity) {
  const base = providerLights[provider.state];
  const link = gateway === 'connected' ? { ...base, label: provider.label ?? base.label } : gatewayLights[gateway];
  const activity: ActivityLight | undefined = link.state === 'offline' || link.state === 'disabled'
    ? undefined : counts.waiting > 0 ? { state: 'waiting', label: `等你处理 ${counts.waiting}`, shortLabel: `待处理 ${counts.waiting}`, count: counts.waiting }
    : counts.running > 0 ? { state: 'running', label: `运行中 ${counts.running}`, shortLabel: `运行 ${counts.running}`, count: counts.running }
    : { state: 'idle', label: '空闲' };
  return { link, activity };
}

export function countAgentActivity(threads: readonly Pick<ThreadSummaryModel, 'agent' | 'state'>[]): Record<AgentId, AgentActivity> {
  const counts = { codex: { running: 0, waiting: 0 }, antigravity: { running: 0, waiting: 0 }, claude: { running: 0, waiting: 0 } };
  for (const { agent, state } of threads) {
    if (state === 'running' || state === 'waiting') counts[agent][state]++;
  }
  return counts;
}

export function claudeOfflineLink(message?: string): AgentLink {
  if (message && /代理不可用|proxy_unavailable/i.test(message)) return { state: 'proxy' };
  if (message && /网络隔离|claude_isolation_required/i.test(message)) return { state: 'isolation' };
  if (message && /未登录|需要登录|请先登录|登录已失效/.test(message)) return { state: 'login' };
  return { state: 'offline', label: 'CLI 未就绪' };
}

export function linkFrom(state: GatewayState): LinkInfo {
  const via = state.route === 'lan' ? '局域网' : state.route === 'tailscale' ? 'Tailscale' : undefined;
  return {
    phase: state.phase,
    computer: state.name,
    via,
    ...(state.cellularStatus ? { cellularStatus: state.cellularStatus } : {}),
    needsLanPairing: state.needsLanPairing,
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
