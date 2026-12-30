import React from 'react';
import {
  ExternalLink,
  FolderOpen,
  Play,
  RefreshCw,
  Shield,
  Smartphone,
  Square,
  TerminalSquare,
  Wifi,
  WifiOff
} from 'lucide-react';
import { formatExactDateTime, sanitizePlainText } from '../state';
import type {
  WorkbenchDeviceSummary,
  WorkbenchGatewayInfo,
  WorkbenchLogsResponse
} from '../types';

interface DevicesSettingsPanelProps {
  gatewayOnline: boolean;
  gatewayInfo: WorkbenchGatewayInfo | null;
  devices: WorkbenchDeviceSummary[];
  logs: WorkbenchLogsResponse | null;
  loadingLogs: boolean;
  actionBusy: string | null;
  actionNotice: string | null;
  onStartGateway: () => void;
  onStopGateway: () => void;
  onOpenManager: () => void;
  onOpenPhonePreview: () => void;
  onOpenLogsFolder: () => void;
  onRefreshLogs: () => void;
}

export const DevicesSettingsPanel: React.FC<DevicesSettingsPanelProps> = ({
  gatewayOnline,
  gatewayInfo,
  devices,
  logs,
  loadingLogs,
  actionBusy,
  actionNotice,
  onStartGateway,
  onStopGateway,
  onOpenManager,
  onOpenPhonePreview,
  onOpenLogsFolder,
  onRefreshLogs
}) => {
  const lanCount = gatewayInfo?.lanUrls?.length ?? 0;
  const tailscaleCount = gatewayInfo?.tailscaleUrls?.length ?? 0;

  return (
    <div className="wb-page-scroll" data-testid="devices-settings-panel">
      <div className="wb-panel-header">
        <div>
          <h1 className="wb-panel-title">设备与设置</h1>
          <p className="wb-panel-desc">
            关闭工作台窗口不会停止网关或断开手机连接。
          </p>
        </div>
      </div>

      {actionNotice && (
        <div className="wb-inline-notice wb-notice-wide" role="status" aria-live="polite">
          {actionNotice}
        </div>
      )}

      <div className="wb-devices-grid">
        <section className="wb-app-card" aria-label="本机网关状态与控制">
          <div className="wb-app-card-head">
            <div>
              <div className="wb-app-title-row">
                <h3>本机网关</h3>
                <span className={`wb-gateway-pill ${gatewayOnline ? 'is-online' : 'is-offline'}`}>
                  {gatewayOnline ? <Wifi size={13} aria-hidden="true" /> : <WifiOff size={13} aria-hidden="true" />}
                  <span>{gatewayOnline ? '运行中' : '已离线'}</span>
                </span>
              </div>
              <p className="wb-app-subtitle">
                只读任务聚合与手机中继共享同一本机网关。
              </p>
            </div>
          </div>

          <div className="wb-kv-grid">
            <div className="wb-kv-item">
              <span className="wb-meta-label">版本</span>
              <span className="wb-mono">{sanitizePlainText(gatewayInfo?.version, '—')}</span>
            </div>
            <div className="wb-kv-item">
              <span className="wb-meta-label">主机 / 端口</span>
              <span className="wb-mono">
                {sanitizePlainText(gatewayInfo?.hostname, '127.0.0.1')}
                {gatewayInfo?.port ? `:${gatewayInfo.port}` : ''}
              </span>
            </div>
            <div className="wb-kv-item">
              <span className="wb-meta-label">启动时间</span>
              <span className="wb-mono">{formatExactDateTime(gatewayInfo?.startedAt)}</span>
            </div>
            <div className="wb-kv-item">
              <span className="wb-meta-label">局域网 / Tailscale</span>
              <span>
                LAN {gatewayInfo?.phoneLanReady ? `已就绪 (${lanCount})` : `未启用 (${lanCount})`} · Tailscale{' '}
                {tailscaleCount > 0 ? `已就绪 (${tailscaleCount})` : '未检测到'}
              </span>
            </div>
            <div className="wb-kv-item">
              <span className="wb-meta-label">本机访问密码</span>
              <span>{gatewayInfo?.passwordConfigured ? '已配置' : '未配置'}</span>
            </div>
            <div className="wb-kv-item">
              <span className="wb-meta-label">活跃连接数</span>
              <span className="wb-mono">
                {typeof gatewayInfo?.connections === 'number'
                  ? gatewayInfo.connections
                  : gatewayInfo?.connections && typeof gatewayInfo.connections === 'object'
                    ? `${gatewayInfo.connections.total}（手机 ${gatewayInfo.connections.mobile} / 网页 ${gatewayInfo.connections.web}）`
                    : devices.length}
              </span>
            </div>
          </div>

          <div className="wb-app-action-row">
            {!gatewayOnline ? (
              <button
                type="button"
                className="wb-btn wb-btn-primary wb-btn-sm"
                onClick={onStartGateway}
                disabled={actionBusy === 'start'}
                data-testid="devices-start-gateway-btn"
              >
                <Play size={14} aria-hidden="true" />
                <span>{actionBusy === 'start' ? '正在启动…' : '启动网关'}</span>
              </button>
            ) : (
              <button
                type="button"
                className="wb-btn wb-btn-danger wb-btn-sm"
                onClick={onStopGateway}
                disabled={actionBusy === 'stop'}
                data-testid="devices-stop-gateway-btn"
              >
                <Square size={13} aria-hidden="true" />
                <span>{actionBusy === 'stop' ? '正在停止…' : '停止网关'}</span>
              </button>
            )}

            <button
              type="button"
              className="wb-btn wb-btn-secondary wb-btn-sm"
              onClick={onOpenManager}
              data-testid="open-manager-btn"
            >
              <ExternalLink size={14} aria-hidden="true" />
              <span>打开原总控台与配对管理 (/deskduo)</span>
            </button>

            <button
              type="button"
              className="wb-btn wb-btn-secondary wb-btn-sm"
              onClick={onOpenPhonePreview}
              data-testid="open-phone-preview-btn"
            >
              <Smartphone size={14} aria-hidden="true" />
              <span>手机网页预览</span>
            </button>

            <button
              type="button"
              className="wb-btn wb-btn-ghost wb-btn-sm"
              onClick={onOpenLogsFolder}
              data-testid="open-logs-folder-btn"
            >
              <FolderOpen size={14} aria-hidden="true" />
              <span>打开日志目录</span>
            </button>
          </div>
        </section>

        <section className="wb-app-card" aria-label="手机与已连接设备">
          <div className="wb-subhead">
            <span className="wb-subhead-with-icon">
              <Smartphone size={15} aria-hidden="true" />
              <strong>已配对 / 连接设备 ({devices.length})</strong>
            </span>
          </div>

          <div className="wb-app-alert wb-alert-info">
            <Shield size={15} aria-hidden="true" />
            <div>
              <strong>配对安全边界</strong>
              <p>
                配对码与访问密钥不会在此自动展示；如需配对新手机，请打开“原总控台与配对管理”。
              </p>
            </div>
          </div>

          {devices.length === 0 ? (
            <div className="wb-candidates-empty">
              当前无已连接手机设备。本桌面工作台完全独立运行，无需手机在线即可监控 Codex、Antigravity 与 Claude 任务。
            </div>
          ) : (
            <div className="wb-device-list">
              {devices.map(dev => (
                <div key={dev.id} className="wb-device-row">
                  <div>
                    <strong>{sanitizePlainText(dev.name, '移动设备')}</strong>
                    <div className="wb-device-meta">
                      {dev.platform ? sanitizePlainText(dev.platform) : '移动端'}
                      {dev.transport ? ` · ${sanitizePlainText(dev.transport)}` : ''}
                      {dev.lastSeenAt ? ` · 最近活跃 ${formatExactDateTime(dev.lastSeenAt)}` : ''}
                    </div>
                  </div>
                  <span className={`wb-cand-chip ${dev.connected ? 'wb-cand-running' : ''}`}>
                    {dev.connected ? '在线' : '离线'}
                  </span>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>

      <section className="wb-app-card wb-logs-card" aria-label="近期网关日志">
        <div className="wb-subhead">
          <span className="wb-subhead-with-icon">
            <TerminalSquare size={15} aria-hidden="true" />
            <strong>近期网关日志（已脱敏）</strong>
          </span>
          <button
            type="button"
            className="wb-btn wb-btn-secondary wb-btn-xs"
            onClick={onRefreshLogs}
            disabled={loadingLogs}
            data-testid="refresh-logs-btn"
          >
            <RefreshCw size={12} aria-hidden="true" className={loadingLogs ? 'wb-spin' : undefined} />
            <span>{loadingLogs ? '读取中…' : '刷新日志'}</span>
          </button>
        </div>

        {logs?.error ? (
          <div className="wb-card-feedback wb-fb-err">{sanitizePlainText(logs.error)}</div>
        ) : (
          <pre className="wb-logs-pre wb-mono" data-testid="gateway-logs-viewer">
            {logs && logs.lines.length > 0
              ? logs.lines.map(line => sanitizePlainText(line)).join('\n')
              : loadingLogs
                ? '正在加载脱敏日志…'
                : '暂无可显示的近期日志。'}
          </pre>
        )}
      </section>
    </div>
  );
};
