import React from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Play,
  RefreshCw,
  Wifi,
  WifiOff
} from 'lucide-react';
import {
  AGENT_LABELS,
  formatClockTime,
  formatExactDateTime,
  formatProviderCardMetrics
} from '../state';
import type { WorkbenchAgent, WorkbenchGatewayInfo, WorkbenchProviderSummary } from '../types';

interface TopStatusBarProps {
  gatewayOnline: boolean;
  gatewayInfo: WorkbenchGatewayInfo | null;
  lastSuccessAt: string | null;
  refreshing: boolean;
  startingGateway: boolean;
  providers: WorkbenchProviderSummary[];
  activeAgent: WorkbenchAgent | 'all';
  showProviderCards: boolean;
  onRefresh: () => void;
  onStartGateway: () => void;
  onToggleAgentFilter: (agent: WorkbenchAgent) => void;
}

const DEFAULT_PROVIDERS: WorkbenchProviderSummary[] = [
  {
    agent: 'codex',
    label: 'Codex',
    status: 'offline',
    statusLabel: '未连接',
    runningCount: 0,
    backgroundCount: 0,
    needsMeCount: 0,
    completedCount: 0,
    failedCount: 0,
    totalLoaded: 0,
    partial: false,
    lastSuccessAt: null
  },
  {
    agent: 'antigravity',
    label: 'Antigravity',
    status: 'offline',
    statusLabel: '未连接',
    runningCount: 0,
    backgroundCount: 0,
    needsMeCount: 0,
    completedCount: 0,
    failedCount: 0,
    totalLoaded: 0,
    partial: false,
    lastSuccessAt: null
  },
  {
    agent: 'claude',
    label: 'Claude',
    status: 'offline',
    statusLabel: '未连接',
    runningCount: 0,
    backgroundCount: 0,
    needsMeCount: 0,
    completedCount: 0,
    failedCount: 0,
    totalLoaded: 0,
    partial: false,
    lastSuccessAt: null
  }
];

function providerTone(provider: WorkbenchProviderSummary, gatewayOnline: boolean): 'ok' | 'warn' | 'err' {
  if (!gatewayOnline || provider.status === 'offline' || provider.status === 'error') {
    return 'err';
  }
  if (
    provider.partial ||
    provider.error ||
    provider.status === 'degraded' ||
    provider.status === 'unconfigured' ||
    provider.status === 'starting' ||
    provider.status === 'restarting'
  ) {
    return 'warn';
  }
  return 'ok';
}

export const TopStatusBar: React.FC<TopStatusBarProps> = ({
  gatewayOnline,
  gatewayInfo,
  lastSuccessAt,
  refreshing,
  startingGateway,
  providers,
  activeAgent,
  showProviderCards,
  onRefresh,
  onStartGateway,
  onToggleAgentFilter
}) => {
  const orderedAgents: WorkbenchAgent[] = ['codex', 'antigravity', 'claude'];
  const providerList = orderedAgents.map(agent => {
    const found = providers.find(p => p.agent === agent);
    if (found) return found;
    return DEFAULT_PROVIDERS.find(p => p.agent === agent)!;
  });

  return (
    <header className="wb-topbar">
      <div className="wb-topbar-row">
        <div className="wb-gateway-pill-group">
          <span
            className={`wb-gateway-pill ${gatewayOnline ? 'is-online' : 'is-offline'}`}
            data-testid="gateway-status-badge"
          >
            {gatewayOnline ? (
              <Wifi size={14} strokeWidth={2.2} aria-hidden="true" />
            ) : (
              <WifiOff size={14} strokeWidth={2.2} aria-hidden="true" />
            )}
            <span>{gatewayOnline ? '网关在线' : '网关离线'}</span>
            {gatewayOnline && gatewayInfo?.port ? (
              <span className="wb-mono wb-gateway-port">:{gatewayInfo.port}</span>
            ) : null}
          </span>

          {!gatewayOnline && (
            <button
              type="button"
              className="wb-btn wb-btn-primary wb-btn-sm"
              onClick={onStartGateway}
              disabled={startingGateway}
              data-testid="topbar-start-gateway"
            >
              <Play size={13} strokeWidth={2.2} aria-hidden="true" />
              <span>{startingGateway ? '正在启动网关…' : '启动网关'}</span>
            </button>
          )}

          <span
            className="wb-last-updated"
            title={lastSuccessAt ? `上次成功更新时间：${formatExactDateTime(lastSuccessAt)}` : '尚未成功同步'}
            data-testid="last-success-time"
          >
            上次成功更新：<strong className="wb-mono">{formatClockTime(lastSuccessAt)}</strong>
          </span>
        </div>

        <div className="wb-topbar-actions">
          <button
            type="button"
            className="wb-btn wb-btn-secondary wb-btn-sm"
            onClick={onRefresh}
            disabled={refreshing}
            data-testid="manual-refresh-btn"
          >
            <RefreshCw
              size={14}
              strokeWidth={2.1}
              aria-hidden="true"
              className={refreshing ? 'wb-spin' : undefined}
            />
            <span>{refreshing ? '刷新中…' : '刷新'}</span>
          </button>
        </div>
      </div>

      {showProviderCards && (
        <div className="wb-provider-strip" role="group" aria-label="助手状态与筛选">
          {providerList.map(provider => {
            const active = activeAgent === provider.agent;
            const tone = providerTone(provider, gatewayOnline);
            const metrics = formatProviderCardMetrics(provider, gatewayOnline);
            const StatusIcon = tone === 'ok' ? CheckCircle2 : tone === 'warn' ? AlertTriangle : WifiOff;
            const statusText = !gatewayOnline
              ? '离线'
              : provider.partial
                ? '部分待核实'
                : provider.statusLabel || (tone === 'ok' ? '正常' : '异常');

            return (
              <button
                key={provider.agent}
                type="button"
                className={`wb-provider-card wb-provider-${tone}${active ? ' is-selected' : ''}`}
                aria-pressed={active}
                data-provider-card={provider.agent}
                onClick={() => onToggleAgentFilter(provider.agent)}
                title={`${provider.label || AGENT_LABELS[provider.agent]}（点击筛选）${
                  provider.error ? ` — ${provider.error}` : provider.partialReason ? ` — ${provider.partialReason}` : ''
                }`}
              >
                <div className="wb-provider-card-head">
                  <div className="wb-provider-title-wrap">
                    <span className="wb-provider-name">{provider.label || AGENT_LABELS[provider.agent]}</span>
                    {provider.runtimeLabel && (
                      <span className="wb-runtime-chip">{provider.runtimeLabel}</span>
                    )}
                  </div>
                  <span className={`wb-provider-state wb-pstate-${tone}`}>
                    <StatusIcon size={12} strokeWidth={2.2} aria-hidden="true" />
                    <span>{statusText}</span>
                  </span>
                </div>

                <div className="wb-provider-metrics">
                  <span
                    className={`wb-metric${provider.needsMeCount > 0 ? ' is-alert' : ''}`}
                    data-testid={`provider-needs-${provider.agent}`}
                  >
                    待处理 <strong className="wb-mono">{metrics.needsMeText}</strong>
                  </span>
                  <span
                    className={`wb-metric${metrics.totalActive > 0 ? ' is-active' : ''}`}
                    data-testid={`provider-running-${provider.agent}`}
                  >
                    运行 <strong className="wb-mono">{metrics.runningText}</strong>
                    {metrics.runningSubText ? (
                      <span className="wb-metric-sub">{metrics.runningSubText}</span>
                    ) : null}
                  </span>
                  <span
                    className="wb-metric wb-metric-muted"
                    data-testid={`provider-loaded-${provider.agent}`}
                  >
                    已载入 <strong className="wb-mono">{metrics.loadedText}</strong>
                  </span>
                </div>
              </button>
            );
          })}
        </div>
      )}
    </header>
  );
};
