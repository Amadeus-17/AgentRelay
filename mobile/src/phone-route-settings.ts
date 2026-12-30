export const routeChoices = [
  { id: 'follow', label: '跟随电脑' },
  { id: 'auto', label: '智能' },
  { id: 'lan', label: '仅局域网' },
  { id: 'tailscale', label: '仅 Tailscale' },
  { id: 'relay', label: '仅自建中继' },
  { id: 'lan-first', label: '局域网优先' },
  { id: 'tailscale-first', label: 'Tailscale 优先' },
  { id: 'relay-first', label: '自建中继优先' },
] as const;

export type PhoneRouteMode = typeof routeChoices[number]['id'];
export type AccessNotice = 'paused' | 'readonly';

export function accessNoticeText(reason: AccessNotice) {
  return reason === 'paused'
    ? '电脑暂停了这台手机的访问。请在电脑的设备管理中恢复，无需解除配对。'
    : '电脑只允许这台手机查看，刚才的操作未执行。请在电脑的设备管理中调整权限。';
}

export const staleRouteHint = '如果电脑更换了地址或连接方式，请先重新连接。仍然连不上时，重新扫码可更新地址，无需先解除配对。';
export interface ComputerRoutePolicy {
  revision: number;
  lanEnabled: boolean;
  tailscaleEnabled: boolean;
  relayEnabled?: boolean;
  preferred: 'auto' | 'lan' | 'tailscale' | 'relay';
  preferredV2?: 'auto' | 'lan' | 'tailscale' | 'relay';
}

export function phoneRouteHint(mode: PhoneRouteMode, policy?: ComputerRoutePolicy) {
  const lanOn = policy ? policy.lanEnabled : true;
  const tsOn = policy ? policy.tailscaleEnabled : true;
  const relayOn = policy ? policy.relayEnabled === true : false;
  const effectivePreferred = policy?.preferredV2 ?? policy?.preferred;

  if (policy && !lanOn && !tsOn && !relayOn) return '电脑暂未开放连接，请在电脑端开启一条线路。';
  if (mode === 'lan' && policy?.lanEnabled === false) return '电脑已关闭局域网。请在电脑端开启，或切换手机连接方式。';
  if (mode === 'tailscale' && policy?.tailscaleEnabled === false) return '电脑已关闭 Tailscale。请在电脑端开启，或切换手机连接方式。';
  if (mode === 'relay' && policy && !relayOn) return '电脑未开启自建中继。请在电脑端开启并配置中继，或切换手机连接方式。';
  if (mode === 'lan') return '只连接电脑所在的局域网，离开后保持离线。';
  if (mode === 'tailscale') return '只通过 Tailscale 连接，不查找局域网设备。';
  if (mode === 'relay') return '只通过自建中继连接，不查找局域网设备，也无需 Tailscale。';
  if (policy) {
    const enabled: string[] = [];
    if (lanOn) enabled.push('局域网');
    if (tsOn) enabled.push('Tailscale');
    if (relayOn) enabled.push('自建中继');
    if (enabled.length === 1) {
      return enabled[0] === 'Tailscale' ? '电脑当前只开放 Tailscale。' : `电脑当前只开放${enabled[0]}。`;
    }
  }
  if (mode === 'follow' && !policy) return '电脑暂未提供偏好，手机会智能选路。';
  const preferred = mode === 'follow' ? effectivePreferred
    : mode === 'auto' ? 'auto'
    : mode === 'lan-first' ? 'lan'
    : mode === 'relay-first' ? 'relay'
    : 'tailscale';
  if (preferred === 'lan') return '优先连接局域网，不可用时尝试其他可用线路。';
  if (preferred === 'tailscale') return '优先连接 Tailscale，不可用时尝试其他可用线路。';
  if (preferred === 'relay') return '优先连接自建中继，不可用时尝试其他可用线路。';
  return '根据当前网络自动选择可用线路。';
}
