import type { GatewayRestartPhase } from '../gateway-restart';

export function GatewayRestartBanner({ phase }: { phase?: GatewayRestartPhase }) {
  if (!phase) return null;
  return <p className="dd-notice dd-restart-notice" role="status">
    <strong>{phase === 'announced' ? '网关即将重启' : '网关正在重启'}</strong>
    <span>连接恢复后会自动同步，草稿会保留。</span>
  </p>;
}
