import type { GatewayRestartPhase } from '../gateway-restart';

export function GatewayRestartBanner({ phase }: { phase?: GatewayRestartPhase }) {
  if (!phase) return null;
  return <p className="dd-notice dd-restart-notice" role="status">
    <span className="dd-restart-icon" aria-hidden="true">
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M19.5 12a7.5 7.5 0 1 1-2.2-5.3" />
        <path d="M19.5 4.5V9H15" />
      </svg>
    </span>
    <span className="dd-restart-copy">
      <strong>{phase === 'announced' ? '网关即将重启' : '网关正在重启'}</strong>
      <span>连接恢复后会自动同步，草稿会保留。</span>
    </span>
  </p>;
}
