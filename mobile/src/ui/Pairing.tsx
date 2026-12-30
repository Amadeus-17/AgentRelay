import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { COMPANION_ART } from '../assets/companions';
import { accessNoticeText, phoneRouteHint, routeChoices, staleRouteHint, type PhoneRouteMode } from '../phone-route-settings';
import { ChevronDown, ChevronRight, DuoMark, FolderIcon, ScanIcon, ShieldIcon, SparkIcon, TerminalIcon } from './icons';
import { PageBar } from './PageBar';
import { customPreviewHex, useTheme, type AccentPreset, type IconStyle, type ThemeMode } from './theme';
import { composerPetPixelSize, useCompanionSettings, useCustomAsset, type ComposerPetAvatarId, type ComposerPetSize } from './butler/companion-settings';
import type { LinkDisplay, LinkInfo, PairingActions, SettingsActions } from './types';
import { gateway, type GatewayConnectionEvent, type GatewayReadFailure, type GatewayHistoryTiming } from '../gateway';

export function lanMismatchNoticeText(phoneIp?: string): string {
  return `当前 Wi-Fi（${phoneIp || '新网段'}）暂未找到已配对的电脑。正在自动查找可用地址，也可以通过 Tailscale 连接。`;
}

export function lanMismatchDetailText(phoneIp?: string, savedLanHosts?: readonly string[]): string {
  const phone = phoneIp?.trim() || '新网段';
  const saved = savedLanHosts?.map(host => host.trim()).filter(Boolean).join('、');
  return saved
    ? `当前手机 IP（${phone}）与已保存的电脑局域网地址（${saved}）不在同一网段。正在自动查找电脑，必要时可手动输入最新 IP。`
    : `当前手机 IP（${phone}）与已保存的电脑局域网地址不在同一网段。正在自动查找电脑，必要时可手动输入最新 IP。`;
}

const cellularNotice = {
  'no-vpn': '正在使用移动数据。请连接 Tailscale，或在电脑端开启自建中继后再试。',
  'vpn': '正在使用移动数据。其他 VPN 可能会断开 Tailscale，请确认 Tailscale 已连接或使用自建中继，并检查电脑是否在线。',
  'no-route': '已保存的配对只有局域网地址。请在电脑开启自建中继或 Tailscale 后重新扫码配对。',
};

function routeDisplayLabel(route?: string): string {
  if (route === 'lan') return '局域网';
  if (route === 'tailscale') return 'Tailscale';
  if (route === 'relay' || route === '自建中继') return '自建中继';
  return '';
}

const themeModeOptions: ReadonlyArray<{ id: ThemeMode; label: string }> = [
  { id: 'light', label: '浅色' },
  { id: 'dark', label: '深色' },
  { id: 'system', label: '跟随系统' },
];

const accentPresetOptions: ReadonlyArray<{ id: Exclude<AccentPreset, 'custom'>; label: string; dark: string; light: string }> = [
  { id: 'mist', label: '雾蓝', dark: '#93b1ed', light: '#4263aa' },
  { id: 'teal', label: '黛青', dark: '#89b9d2', light: '#216280' },
  { id: 'dusk', label: '暮紫', dark: '#b1a6d5', light: '#65558d' },
  { id: 'turquoise', label: '松石', dark: '#8abdb6', light: '#2d736b' },
  { id: 'amber', label: '琥珀', dark: '#d1ad87', light: '#835928' },
  { id: 'graphite', label: '石墨', dark: '#dcdee2', light: '#2b2e32' },
];

const customColorChips: ReadonlyArray<{ label: string; hue: number; chroma: number }> = [
  { label: '珊瑚', hue: 22, chroma: 0.10 },
  { label: '胭脂', hue: 355, chroma: 0.10 },
  { label: '赭石', hue: 52, chroma: 0.075 },
  { label: '苔绿', hue: 135, chroma: 0.075 },
  { label: '湖蓝', hue: 215, chroma: 0.09 },
  { label: '靛紫', hue: 282, chroma: 0.12 },
];

const iconStyleOptions: ReadonlyArray<{ id: IconStyle; label: string }> = [
  { id: 'duotone', label: '扁平双色' },
  { id: 'geometric', label: '极简几何' },
  { id: 'glassy', label: '玻璃渐变' },
];

const petAvatarOptions: ReadonlyArray<{ id: ComposerPetAvatarId; label: string }> = [
  { id: 'none', label: '不显示' },
  { id: 'xiao-li', label: '猫娘小璃' },
  { id: 'pro-orb', label: '星轨灵核' },
  { id: 'cloud-fox', label: '绒耳灵狐' },
  { id: 'da-fei-yu', label: '大肥鱼' },
  { id: 'custom', label: '自定义' },
];

const petSizeOptions: ReadonlyArray<{ id: ComposerPetSize; label: string; px: number }> = [
  { id: 'small', label: '小', px: 42 },
  { id: 'medium', label: '标准', px: 54 },
  { id: 'large', label: '大', px: 66 },
  { id: 'custom', label: '自定义', px: 54 },
];

type SetIconTone = 'accent' | 'dusk' | 'good' | 'warn' | 'info' | 'muted';

function SetIconWell({ tone, children }: { tone: SetIconTone; children: ReactNode }) {
  return <span className="dd-set-icon" data-tone={tone} aria-hidden="true">{children}</span>;
}

function LaptopIcon() {
  return <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
    <rect x="4" y="5" width="16" height="11" rx="2" /><path d="M2.5 19h19" />
  </svg>;
}

function WifiRouteIcon() {
  return <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
    <path d="M5 12.5a10 10 0 0 1 14 0" /><path d="M8.5 16a5 5 0 0 1 7 0" /><circle cx="12" cy="19.2" r="1" fill="currentColor" stroke="none" />
  </svg>;
}

function BellIcon() {
  return <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
    <path d="M6.5 16.5h11l-1.2-1.8a5 5 0 0 1-.8-2.7V10a3.5 3.5 0 0 0-7 0v2a5 5 0 0 1-.8 2.7z" />
    <path d="M10 19a2 2 0 0 0 4 0" />
  </svg>;
}

function QuietMoonIcon() {
  return <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
    <path d="M19.5 14.5A7.5 7.5 0 0 1 9.5 4.5a7.5 7.5 0 1 0 10 10z" />
  </svg>;
}

function DimEyeIcon() {
  return <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
    <path d="M2.8 12s3.5-5.5 9.2-5.5S21.2 12 21.2 12s-3.5 5.5-9.2 5.5S2.8 12 2.8 12z" />
    <circle cx="12" cy="12" r="2.4" />
  </svg>;
}

function EcoBoltIcon() {
  return <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
    <path d="M13 3.5 5.5 13h5.8L10.5 20.5 18.5 11h-5.8z" />
  </svg>;
}

function ClockLogIcon() {
  return <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
    <circle cx="12" cy="12" r="8" /><path d="M12 8v4l2.8 1.6" />
  </svg>;
}

function AlertCircleIcon() {
  return <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
    <circle cx="12" cy="12" r="8" /><path d="M12 8.5v4" /><circle cx="12" cy="15.8" r=".8" fill="currentColor" stroke="none" />
  </svg>;
}

function PulseDiagIcon() {
  return <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
    <path d="M3.5 12h4l2.2-5 3.6 10 2.2-5h5" />
  </svg>;
}

function ThemePhoneFace({ tone, split }: { tone: 'light' | 'dark'; split?: 'left' | 'right' }) {
  return <span className="dd-phone-face" data-tone={tone} data-split={split}>
    <span className="dd-phone-top" />
    <span className="dd-phone-user" />
    <span className="dd-phone-lines"><i /><i /><i /></span>
    <span className="dd-phone-dock"><span className="dd-phone-send" /></span>
  </span>;
}

function MiniPetPreviewSvg({ avatar, size, customPortrait }: { avatar: ComposerPetAvatarId; size: number; customPortrait?: string | null }) {
  if (avatar === 'none') {
    return <span className="dd-pet-preview-off">已隐藏</span>;
  }
  if (avatar === 'pro-orb') {
    const orbSize = Math.round(Math.min(44, Math.max(22, size * 0.72)));
    return <svg width={orbSize} height={orbSize} viewBox="0 0 32 32" fill="none" aria-hidden="true">
      <circle cx="16" cy="16" r="12" fill="var(--accent-container)" stroke="var(--accent)" strokeWidth="1.6" />
      <path d="M16 7.5 18.2 13.8 24.5 16 18.2 18.2 16 24.5 13.8 18.2 7.5 16 13.8 13.8Z" fill="var(--accent)" />
    </svg>;
  }
  if (avatar === 'cloud-fox') {
    return <img
      src={COMPANION_ART.cloudFox.chibi}
      alt=""
      aria-hidden="true"
      draggable={false}
      className="dd-pet-preview-chibi"
      style={{ height: size }}
    />;
  }
  if (avatar === 'da-fei-yu') {
    return <img
      src={COMPANION_ART.daFeiYu.chibi}
      alt=""
      aria-hidden="true"
      draggable={false}
      className="dd-pet-preview-chibi"
      style={{ height: size }}
    />;
  }
  if (avatar === 'custom') {
    const photoSize = Math.round(Math.min(54, Math.max(24, size * 0.82)));
    if (customPortrait) {
      return <img src={customPortrait} alt="" aria-hidden="true" draggable={false} width={photoSize} height={photoSize} className="dd-pet-preview-img" />;
    }
    return <svg width={photoSize} height={photoSize} viewBox="0 0 36 36" fill="none" aria-hidden="true">
      <rect x="4" y="4" width="28" height="28" rx="9" fill="var(--accent-container)" stroke="var(--accent)" strokeWidth="1.5" />
      <circle cx="13.5" cy="13.5" r="2.5" fill="var(--accent)" />
      <path d="M8.5 25.5 15 19l4.5 4.2 3.5-3.2 4.5 5.5H8.5Z" fill="var(--accent)" opacity=".75" />
    </svg>;
  }
  return <img
    src={COMPANION_ART.xiaoLi.chibi}
    alt=""
    aria-hidden="true"
    draggable={false}
    className="dd-pet-preview-chibi"
    style={{ height: size }}
  />;
}

export function LanMismatchNotice({ shown, link, onOpenSettings }: {
  shown: LinkDisplay;
  link: Pick<LinkInfo, 'lanMismatch' | 'phoneIp' | 'cellularStatus' | 'routeMode' | 'routePolicy' | 'accessNotice' | 'noAvailableRoutes' | 'quarantinedRelayCount'>;
  onOpenSettings: () => void;
}) {
  const relayOnly = link.routeMode === 'relay';
  const relayEnabled = link.routePolicy?.relayEnabled === true;
  const restricted = link.routeMode === 'lan' || link.routeMode === 'tailscale' || relayOnly ||
    link.routePolicy?.lanEnabled === false ||
    (link.routePolicy?.tailscaleEnabled === false && !relayEnabled);
  const showCellular = Boolean(link.cellularStatus) && !relayOnly && !relayEnabled;
  const noRoutes = Boolean(link.noAvailableRoutes);
  if (shown !== 'offline' || (!link.accessNotice && !noRoutes && !restricted && !showCellular && !link.lanMismatch)) return null;
  const noRoutesText = (link.quarantinedRelayCount ?? 0) > 0
    ? '已配对，暂无可用线路（旧中继地址不兼容已隔离），请更新地址或重新扫码更新线路。'
    : '已配对，暂无可用线路，请更新连接地址或重新扫码更新线路。';
  return <div className="dd-notice dd-lan-mismatch-notice" role="status">
    <span>{link.accessNotice ? accessNoticeText(link.accessNotice) :
      noRoutes ? noRoutesText :
      restricted ? phoneRouteHint(link.routeMode ?? 'follow', link.routePolicy) :
      showCellular && link.cellularStatus ? cellularNotice[link.cellularStatus] : lanMismatchNoticeText(link.phoneIp)}</span>
    <button type="button" className="dd-link-btn dd-lan-mismatch-action" onClick={onOpenSettings}>
      {noRoutes ? '更新连接地址' : '去设置连接'}<ChevronRight size={15} />
    </button>
  </div>;
}

export function RestoringPairing({ message, onRetry, onForget }: { message?: string; onRetry: () => void; onForget: () => void }) {
  return <main className="dd-restore" role="status" aria-label="正在恢复配对">
    <div className={'dd-pair-logo' + (!message ? ' dd-pair-logo-pulse' : '')}><DuoMark size={58} /></div>
    {!message ? <span className="dd-pill dd-restore-status">
      <span className="dd-activity-dot" data-state="running" aria-hidden="true" />
      <span>正在恢复配对…</span>
    </span> : <section className="dd-card dd-restore-card">
      <span className="dd-restore-badge" aria-hidden="true">
        <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
          <path d="M12 9v4" />
          <path d="M12 17h.01" />
          <path d="M10.3 4.3 2.9 17.2A1.9 1.9 0 0 0 4.5 20h15a1.9 1.9 0 0 0 1.6-2.8L13.7 4.3a1.9 1.9 0 0 0-3.4 0Z" />
        </svg>
      </span>
      <p>{message}</p>
      <div className="dd-restore-actions">
        <button type="button" className="dd-primary" onClick={onRetry}>重试</button>
        <button type="button" className="dd-secondary dd-danger" onClick={onForget}>清除失效配对</button>
      </div>
    </section>}
  </main>;
}

export function Pairing({ actions }: { actions: PairingActions }) {
  const [paste, setPaste] = useState(false);
  const [text, setText] = useState('');
  return <div className="dd-pair">
    <div className="dd-pair-inner">
      <div className="dd-pair-hero">
        <div className="dd-pair-logo"><DuoMark size={60} /></div>
        <span className="dd-pair-eyebrow">AGENTRELAY · 接力</span>
        <h1>把电脑里的 Agent<br />接力到口袋</h1>
        <p>在手机上接续 Codex、Antigravity 与 Claude Code，随时查看进度或在运行中补充指令。</p>
      </div>
      <div className="dd-pair-footer">
        <section className="dd-card dd-steps-hint" aria-label="配对步骤">
          <div className="dd-step-item"><b>1</b><span>让电脑和手机连上同一局域网、加入同一个 Tailscale 网络，或在电脑端开启自建中继。</span></div>
          <div className="dd-step-item"><b>2</b><span>在电脑上运行 AgentRelay，打开管理页显示配对二维码。</span></div>
          <div className="dd-step-item"><b>3</b><span>点下面的按钮扫码，二维码 10 分钟内有效。</span></div>
        </section>
        <button type="button" className="dd-primary dd-pair-cta" disabled={actions.busy} onClick={actions.scan}>
          <ScanIcon size={19} />{actions.busy ? '正在配对…' : '扫码配对'}
        </button>
        {!paste ? <button type="button" className="dd-link-btn dd-pair-alt" onClick={() => setPaste(true)}>改为粘贴配对信息</button>
          : <section className="dd-card dd-paste">
            <textarea value={text} spellCheck={false} autoComplete="off" maxLength={4096}
              placeholder="粘贴电脑管理页复制的配对信息" onChange={event => setText(event.currentTarget.value)} />
            <div className="dd-paste-actions">
              <button type="button" className="dd-secondary" disabled={actions.busy} onClick={() => { setPaste(false); setText(''); }}>取消</button>
              <button type="button" className="dd-primary dd-paste-submit" disabled={actions.busy || !text.trim()}
                onClick={() => { const value = text; setText(''); actions.paste(value); }}>配对</button>
            </div>
          </section>}
        {actions.message && <p className="dd-notice" data-tone="error">{actions.message}</p>}
      </div>
    </div>
  </div>;
}

const phaseText: Record<LinkDisplay, string> = {
  restoring: '正在恢复连接', unpaired: '未配对', connecting: '正在连接', connected: '已连接', offline: '连接中断',
  reconnecting: '重新连接中',
};

export function Settings({ link, actions, onBack }: { link: LinkInfo; actions: SettingsActions; onBack: () => void }) {
  const {
    mode, resolved, accent, iconStyle, customHue, customChroma,
    setMode, setAccent, setIconStyle, setCustomColor,
  } = useTheme();
  const [companion, patchCompanion, patchPet] = useCompanionSettings();
  const customPortrait = useCustomAsset('portrait');
  const [confirm, setConfirm] = useState(false);
  const [lanOpen, setLanOpen] = useState(Boolean(link.lanMismatch));
  const [lanIp, setLanIp] = useState('');
  const lanAllowed = link.routeMode !== 'tailscale' && link.routeMode !== 'relay' && link.routePolicy?.lanEnabled !== false;
  const [networkCounts, setNetworkCounts] = useState<Record<string, number>>();
  const [networkEvents, setNetworkEvents] = useState<GatewayConnectionEvent[]>();
  const [readFailures, setReadFailures] = useState<GatewayReadFailure[]>();
  const [historyTimings, setHistoryTimings] = useState<GatewayHistoryTiming[]>([]);
  useEffect(() => {
    if (link.lanMismatch) setLanOpen(true);
  }, [link.lanMismatch]);

  const hueTrackGradient = useMemo(() => {
    const stops: string[] = [];
    for (let h = 0; h <= 360; h += 15) {
      stops.push(customPreviewHex(resolved, h % 360, customChroma));
    }
    return `linear-gradient(90deg, ${stops.join(', ')})`;
  }, [resolved, customChroma]);

  const customSwatchHex = useMemo(
    () => customPreviewHex(resolved, customHue, customChroma),
    [resolved, customHue, customChroma],
  );

  const submitLanProbe = () => {
    if (!lanAllowed || actions.busy || !lanIp.trim()) return;
    void actions.probeLanAddress?.(lanIp);
  };
  const linkReasons: Record<string, string> = { started: '首次连接', recovered: '连接恢复', timeout: '等待超时',
    dns: '域名解析失败', unreachable: '地址不可达', pin: '证书指纹不符', relay_auth: '自建中继认证失败',
    relay_offline: '电脑未连接到自建中继', rate_limited: '中继连接过于频繁', io: '网络错误',
    closed: '网关关闭连接', auth: '登录状态失效', route_switch: '切换线路', background: 'App 进入后台', manual_reconnect: '手动重新连接',
    network_changed: '默认网络变化', transport_lost: '当前网络断开',
    route_policy: '连接偏好已更新',
    device_paused: '电脑已暂停访问',
    heartbeat: '连续两次心跳未回复', lan_stable: '局域网连续三次探测成功',
    resume_reselect: '恢复前台时重新选路', send_rejected: '连接已不可写', renewal: '配对会话续期',
    frame_too_large: '消息过大，正在重新同步' };
  const background = actions.background;
  const activeAccentLabel = accent === 'custom'
    ? `自定义 · ${Math.round(customHue)}°`
    : accentPresetOptions.find(item => item.id === accent)?.label ?? '雾蓝';
  const activeIconStyleLabel = iconStyleOptions.find(item => item.id === iconStyle)?.label ?? '扁平双色';

  const pet = companion.pet;
  const petPreviewPx = composerPetPixelSize(pet);
  const petPercent = Math.round((pet.customPx / 54) * 100);
  const petTemporarilyHidden = Boolean(pet.hiddenUntil && pet.hiddenUntil > Date.now());

  return <div className="dd-page dd-settings">
    <PageBar title="设置" onBack={onBack} />

    <h2 className="dd-set-heading">明暗与外观</h2>
    <section className="dd-card dd-set-card dd-appearance-card" aria-label="外观与配色">
      <div className="dd-theme-modes" role="radiogroup" aria-label="外观模式">
        {themeModeOptions.map(option => {
          const active = mode === option.id;
          return <button key={option.id} type="button" role="radio" aria-checked={active}
            className="dd-theme-option" onClick={() => setMode(option.id)}>
            <span className="dd-theme-phone-frame" aria-hidden="true">
              <span className="dd-theme-preview" data-preview={option.id}>
                {option.id === 'system' ? <>
                  <ThemePhoneFace tone="light" split="left" />
                  <ThemePhoneFace tone="dark" split="right" />
                </> : <ThemePhoneFace tone={option.id} />}
              </span>
            </span>
            <span className="dd-theme-label">{option.label}</span>
          </button>;
        })}
      </div>

      <div className="dd-appearance-divider" />

      <div className="dd-accent-block">
        <div className="dd-accent-head">
          <span>主题配色</span>
          <small>{activeAccentLabel}</small>
        </div>
        <div className="dd-accent-swatches" role="radiogroup" aria-label="主题配色">
          {accentPresetOptions.map(preset => {
            const active = accent === preset.id;
            const swatch = resolved === 'light' ? preset.light : preset.dark;
            return <button key={preset.id} type="button" role="radio" aria-checked={active}
              className="dd-accent-swatch" onClick={() => setAccent(preset.id)}>
              <span className="dd-accent-dot" style={{ background: swatch }} aria-hidden="true" />
              <span className="dd-accent-name">{preset.label}</span>
            </button>;
          })}
          <button type="button" role="radio" aria-checked={accent === 'custom'}
            className="dd-accent-swatch" onClick={() => setAccent('custom')}>
            <span className="dd-accent-dot dd-accent-dot-custom" aria-hidden="true">
              <span className="dd-accent-custom-core" style={{ background: customSwatchHex }} />
            </span>
            <span className="dd-accent-name">自定义</span>
          </button>
        </div>

        {accent === 'custom' && <div className="dd-custom-accent-panel">
          <div className="dd-custom-hue-row">
            <span>色相</span>
            <small>{Math.round(customHue)}°</small>
          </div>
          <input
            type="range"
            min={0}
            max={359}
            step={1}
            value={Math.round(customHue)}
            aria-label="自定义色相"
            className="dd-hue-slider"
            style={{ background: hueTrackGradient }}
            onChange={event => setCustomColor(Number(event.currentTarget.value))}
          />
          <div className="dd-custom-chips" role="group" aria-label="精选色板">
            {customColorChips.map(chip => {
              const chipHex = customPreviewHex(resolved, chip.hue, chip.chroma);
              const selected = Math.abs(customHue - chip.hue) <= 3 && Math.abs(customChroma - chip.chroma) <= 0.015;
              return <button key={chip.label} type="button" className="dd-custom-chip" aria-pressed={selected}
                onClick={() => setCustomColor(chip.hue, chip.chroma)}>
                <span className="dd-custom-chip-dot" style={{ background: chipHex }} aria-hidden="true" />
                <span>{chip.label}</span>
              </button>;
            })}
          </div>
        </div>}
      </div>

      <div className="dd-appearance-divider" />

      <div className="dd-icon-style-block">
        <div className="dd-accent-head">
          <span>功能图标</span>
          <small>{activeIconStyleLabel}</small>
        </div>
        <div className="dd-icon-style-grid" role="radiogroup" aria-label="图标风格">
          {iconStyleOptions.map(option => {
            const active = iconStyle === option.id;
            return <button key={option.id} type="button" role="radio" aria-checked={active}
              className="dd-icon-style-card" onClick={() => setIconStyle(option.id)}>
              <span className="dd-icon-style-box" aria-hidden="true">
                <span className="dd-icon-style-preview" data-preview-style={option.id}>
                  <span className="dd-icon-style-tile" data-tone="accent"><SparkIcon size={14} /></span>
                  <span className="dd-icon-style-tile" data-tone="web"><TerminalIcon size={14} /></span>
                  <span className="dd-icon-style-tile" data-tone="edit"><FolderIcon size={14} /></span>
                  <span className="dd-icon-style-tile" data-tone="dusk"><ScanIcon size={14} /></span>
                </span>
              </span>
              <span className="dd-icon-style-label">{option.label}</span>
            </button>;
          })}
        </div>
      </div>
    </section>

    <h2 className="dd-set-heading">桌面伙伴与小宠</h2>
    <section className="dd-card dd-set-card dd-pet-settings-card" aria-label="桌面伙伴与小宠">
      <div className="dd-pet-preview-stage" aria-hidden="true">
        <div
          className="dd-pet-preview-perch"
          data-avatar={pet.avatar}
          data-faded={pet.fadeIdle && pet.avatar !== 'none' ? 'true' : undefined}
        >
          <MiniPetPreviewSvg avatar={pet.avatar} size={petPreviewPx} customPortrait={customPortrait} />
        </div>
        <div className="dd-pet-preview-capsule">
          <span className="dd-pet-preview-plus">+</span>
          <span className="dd-pet-preview-placeholder">发消息…</span>
          <i />
        </div>
      </div>

      <div className="dd-pet-section">
        <div className="dd-accent-head">
          <span>输入框小宠</span>
          <small>{petAvatarOptions.find(item => item.id === pet.avatar)?.label ?? '猫娘小璃'}</small>
        </div>
        <div className="dd-pet-avatar-grid" role="radiogroup" aria-label="输入框小宠">
          {petAvatarOptions.map(option => {
            const active = pet.avatar === option.id;
            return <button key={option.id} type="button" role="radio" aria-checked={active}
              className="dd-pet-avatar-btn" onClick={() => patchPet({ avatar: option.id, hiddenUntil: undefined })}>
              <span className="dd-pet-avatar-glyph" aria-hidden="true">
                <MiniPetPreviewSvg avatar={option.id} size={32} customPortrait={customPortrait} />
              </span>
              <span className="dd-pet-avatar-name">{option.label}</span>
            </button>;
          })}
        </div>
        {petTemporarilyHidden && <div className="dd-pet-hidden-bar">
          <small>小宠当前已暂时隐藏</small>
          <button type="button" className="dd-chip" onClick={() => patchPet({ hiddenUntil: undefined })}>立即显示</button>
        </div>}
      </div>

      <div className="dd-appearance-divider" />

      <div className="dd-pet-section">
        <div className="dd-accent-head">
          <span>小宠尺寸</span>
          <small>{pet.size === 'custom' ? `${petPercent}% · ${pet.customPx}px` : `${petSizeOptions.find(item => item.id === pet.size)?.label} · ${petPreviewPx}px`}</small>
        </div>
        <div className="dd-pet-size-segments" role="radiogroup" aria-label="小宠尺寸">
          {petSizeOptions.map(option => {
            const active = pet.size === option.id;
            return <button key={option.id} type="button" role="radio" aria-checked={active}
              onClick={() => patchPet({ size: option.id })}>
              {option.label}
            </button>;
          })}
        </div>
        {pet.size === 'custom' && <div className="dd-pet-size-slider-wrap">
          <input
            type="range"
            min={32}
            max={80}
            step={2}
            value={pet.customPx}
            aria-label="自定义小宠尺寸"
            className="dd-range-slider"
            onChange={event => patchPet({ customPx: Number(event.currentTarget.value) })}
          />
          <div className="dd-pet-size-marks"><span>32px</span><span>54px</span><span>80px</span></div>
        </div>}
      </div>

      <div className="dd-appearance-divider" />

      <div className="dd-set-row dd-set-switch-row">
        <SetIconWell tone="dusk"><QuietMoonIcon /></SetIconWell>
        <div className="dd-set-copy"><b>安静模式</b><small>点击小宠只触发动作，不弹出文字气泡</small></div>
        <button type="button" role="switch" aria-label="安静模式" aria-checked={pet.quiet}
          className="dd-switch" onClick={() => patchPet({ quiet: !pet.quiet })}>
          <span className="dd-switch-thumb" aria-hidden="true" />
        </button>
      </div>
      <div className="dd-set-row dd-set-switch-row">
        <SetIconWell tone="info"><DimEyeIcon /></SetIconWell>
        <div className="dd-set-copy"><b>闲着时变淡</b><small>对话空闲后自动降低透明度，减少视觉打扰</small></div>
        <button type="button" role="switch" aria-label="闲着时变淡" aria-checked={pet.fadeIdle}
          className="dd-switch" onClick={() => patchPet({ fadeIdle: !pet.fadeIdle })}>
          <span className="dd-switch-thumb" aria-hidden="true" />
        </button>
      </div>
      <div className="dd-set-row dd-set-switch-row">
        <SetIconWell tone="good"><EcoBoltIcon /></SetIconWell>
        <div className="dd-set-copy"><b>低功耗动效</b><small>减弱伙伴舞台与小宠的呼吸、眨眼和跟随动画</small></div>
        <button type="button" role="switch" aria-label="低功耗动效" aria-checked={companion.lowPower}
          className="dd-switch" onClick={() => patchCompanion({ lowPower: !companion.lowPower })}>
          <span className="dd-switch-thumb" aria-hidden="true" />
        </button>
      </div>
    </section>

    <h2 className="dd-set-heading">连接与设备</h2>
    <section className="dd-card dd-set-card">
      <div className="dd-set-row dd-set-host-row">
        <SetIconWell tone="accent"><LaptopIcon /></SetIconWell>
        <div className="dd-set-copy"><strong>{link.computer ?? '电脑'}</strong><small>已配对的电脑</small></div>
        <span className="dd-pill"><span className="dd-dot" data-state={link.display ?? link.phase} />{link.syncing ? '已连接，正在同步' : phaseText[link.display ?? link.phase]}</span>
      </div>
      {link.via && link.phase === 'connected' && <div className="dd-set-row">
        <SetIconWell tone="good"><WifiRouteIcon /></SetIconWell>
        <div className="dd-set-copy"><b>连接方式</b></div>
        <span className="dd-set-val-muted">{link.via}</span>
      </div>}
      {actions.setRouteMode && link.routeMode && <div className="dd-set-row dd-route-settings">
        <label className="dd-set-copy" htmlFor="dd-route-mode"><b>连接偏好</b><small>仅用于这台电脑</small></label>
        <select id="dd-route-mode" aria-describedby="dd-route-hint" value={link.routeMode}
          disabled={actions.busy} onChange={event => void actions.setRouteMode?.(event.currentTarget.value as PhoneRouteMode)}>
          {routeChoices.map(({ id, label }) => <option value={id} key={id}>{label}</option>)}
        </select>
        <small id="dd-route-hint" role="status">{phoneRouteHint(link.routeMode, link.routePolicy)}</small>
      </div>}
      {link.accessNotice && <p className="dd-notice" role="status">{accessNoticeText(link.accessNotice)}</p>}
      {!link.accessNotice && link.noAvailableRoutes && link.phase === 'offline' && <p className="dd-notice" role="status">
        {(link.quarantinedRelayCount ?? 0) > 0
          ? '已配对，暂无可用线路（检测到不兼容的旧中继地址已隔离）。请点击下方“重新扫码配对”更新线路，或输入局域网地址，原有配对与草稿会保留。'
          : '已配对，暂无可用线路。请点击下方“重新扫码配对”更新地址，原有配对与草稿会保留。'}
      </p>}
      {!link.accessNotice && !link.noAvailableRoutes && link.phase === 'offline' && link.routeMode && <p className="dd-notice">{staleRouteHint}</p>}
      {!link.accessNotice && link.cellularStatus && link.phase === 'offline' &&
        link.routeMode !== 'lan' && link.routeMode !== 'relay' &&
        link.routePolicy?.tailscaleEnabled !== false && !link.routePolicy?.relayEnabled &&
        <p className="dd-notice">{cellularNotice[link.cellularStatus]}</p>}
      {lanAllowed && link.needsLanPairing && <p className="dd-notice">重新配对以启用局域网直连。</p>}
      {actions.connectionMessage && <p role="status" className="dd-notice">{actions.connectionMessage}</p>}
      <div className="dd-set-actions">
        <div className="dd-set-primary-group">
          <button type="button" className="dd-primary dd-set-btn-primary" disabled={actions.busy} onClick={actions.reconnect}>重新连接</button>
          {actions.rePair && <button type="button" className="dd-secondary" disabled={actions.busy} onClick={actions.rePair}>重新扫码配对</button>}
        </div>
        {!confirm ? <button type="button" className="dd-secondary dd-danger dd-set-unpair" disabled={actions.busy} onClick={() => setConfirm(true)}>解除配对</button>
          : <div className="dd-set-confirm">
            <p className="dd-notice">解除后会清除本机草稿{actions.pendingCount ? `和 ${actions.pendingCount} 条待发记录` : '和待发记录'}，再次连接需要重新扫码。</p>
            <div className="dd-set-confirm-row">
              <button type="button" className="dd-secondary" onClick={() => setConfirm(false)}>取消</button>
              <button type="button" className="dd-secondary dd-danger" disabled={actions.busy}
                onClick={() => { setConfirm(false); actions.forget(); }}>确认解除配对</button>
            </div>
          </div>}
      </div>
      {lanAllowed && <details className="dd-lan-probe" open={lanOpen} onToggle={event => setLanOpen(event.currentTarget.open)}><summary>
          <span>局域网直连（同 Wi-Fi）</span>
          <ChevronDown size={16} />
        </summary>
        <div className="dd-lan-probe-body">
          {link.lanMismatch && <p className="dd-notice dd-lan-probe-mismatch" role="status">
            {lanMismatchDetailText(link.phoneIp, link.savedLanHosts)}
          </p>}
          <div className="dd-lan-probe-form">
            <input
              type="text"
              inputMode="decimal"
              autoComplete="off"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              maxLength={64}
              value={lanIp}
              aria-label="电脑局域网 IP"
              placeholder="电脑局域网 IP，如 10.20.65.171"
              onChange={event => setLanIp(event.currentTarget.value)}
              onKeyDown={event => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  submitLanProbe();
                }
              }}
            />
            <button
              type="button"
              className="dd-secondary dd-lan-probe-btn"
              disabled={actions.busy || !lanIp.trim()}
              onClick={submitLanProbe}
            >
              验证并连接
            </button>
          </div>
          <small className="dd-lan-probe-hint">仅校验已配对电脑的证书指纹，无需重新扫码。</small>
        </div>
      </details>}
    </section>

    {background?.supported && <>
      <h2 className="dd-set-heading">后台与通知</h2>
      <section className="dd-card dd-set-card">
        <div className="dd-set-row dd-set-switch-row">
          <SetIconWell tone="accent"><ShieldIcon size={17} /></SetIconWell>
          <div className="dd-set-copy"><b>后台保持连接</b><small>切换应用后保持消息连接，掉线时自动重连。可能增加耗电，允许通知时会显示常驻提示。</small></div>
          <button type="button" role="switch" aria-label="后台保持连接" aria-checked={Boolean(background.state.persistentConnection)}
            className="dd-switch" disabled={background.busy}
            onClick={() => void background.setPersistentConnection(!background.state.persistentConnection)}>
            <span className="dd-switch-thumb" aria-hidden="true" />
          </button>
        </div>
        <div className="dd-set-row dd-set-switch-row">
          <SetIconWell tone="warn"><BellIcon /></SetIconWell>
          <div className="dd-set-copy"><b>后台任务通知</b><small>Codex / Claude 任务完成或需要审批时提醒我</small></div>
          <button type="button" role="switch" aria-label="后台任务通知" aria-checked={background.state.enabled}
            className="dd-switch" disabled={background.busy}
            onClick={() => void background.setEnabled(!background.state.enabled)}>
            <span className="dd-switch-thumb" aria-hidden="true" />
          </button>
        </div>
        {(background.state.enabled || background.state.persistentConnection) && <>
          <div className="dd-set-row">
            <SetIconWell tone="info"><WifiRouteIcon /></SetIconWell>
            <div className="dd-set-copy"><b>后台连接</b></div>
            <span className="dd-set-val-muted">{background.state.running
              ? background.state.linkState === 'blocked' ? '网络受限，等待恢复'
                : background.state.linkState === 'checking' ? '正在核验'
                : background.state.connected ? '已连接' : '正在重连'
              : !background.state.persistentConnection && background.state.permission !== 'granted' ? '需要通知权限'
              : background.state.pausedReason ? '已暂停' : background.state.persistentConnection ? '等待后台服务' : '等待任务'}</span>
          </div>
          {background.state.enabled && background.state.permission !== 'granted' && <div className="dd-set-actions">
            <button type="button" className="dd-secondary" disabled={background.busy}
              onClick={() => void background.requestPermission()}>允许系统通知</button>
            {background.state.permission === 'denied' && <small className="dd-set-hint">可在系统的 AgentRelay 应用设置中开启通知。</small>}
          </div>}
        </>}
        {background.error && <p role="status" className="dd-notice">{background.error}</p>}
      </section>
    </>}

    <h2 className="dd-set-heading">诊断与日志</h2>
    <section className="dd-card dd-set-card dd-disclosure-group">
      <details className="dd-disclosure" onToggle={event => {
        if (event.currentTarget.open) void gateway.networkDiagnostics().then(result => setNetworkEvents(result.events ?? [])).catch(() => {});
      }}>
        <summary>
          <span className="dd-disclosure-lead"><SetIconWell tone="accent"><ClockLogIcon /></SetIconWell><span>连接记录</span></span>
          <ChevronDown size={16} />
        </summary>
        <div className="dd-disclosure-body">
          {networkEvents?.length ? <ol className="dd-link-history">
            {[...networkEvents].reverse().map((entry, index) => <li key={entry.at + ':' + index}>
              <div><b>{entry.kind === 'up' ? '已连接' : '断开'}</b>
                <span>{routeDisplayLabel(entry.route)}</span></div>
              <small><time dateTime={new Date(entry.at).toISOString()}>{new Date(entry.at).toLocaleString('zh-CN', { hour12: false })}</time>
                {' · '}{linkReasons[entry.reason] ?? '状态变化'}{entry.durationMs !== undefined &&
                  ` · ${entry.kind === 'up' ? '重连耗时' : '检测前连接时长'} ${(entry.durationMs / 1000).toFixed(1)} 秒`}
                {entry.background !== undefined && (entry.background ? ' · 后台' : ' · 前台')}</small>
              {entry.kind === 'down' && entry.lastFrameAgeMs !== undefined && <small>
                {[
                  `距上次收包 ${(entry.lastFrameAgeMs / 1000).toFixed(1)} 秒`,
                  entry.lastPingAgeMs !== undefined && `距上次探测 ${(entry.lastPingAgeMs / 1000).toFixed(1)} 秒`,
                  entry.backgroundMs !== undefined && `已在后台 ${(entry.backgroundMs / 1000).toFixed(1)} 秒`,
                  entry.previousBackgroundMs !== undefined && `刚从后台返回，后台停留 ${(entry.previousBackgroundMs / 1000).toFixed(1)} 秒`,
                  entry.probeLagMs !== undefined && `最大调度延迟 ${(entry.probeLagMs / 1000).toFixed(1)} 秒`,
                  entry.networkBlocked && '系统限制网络',
                ].filter(Boolean).join(' · ')}
              </small>}
            </li>)}
          </ol> : networkEvents && <p className="dd-desktop-action">暂无连接记录。</p>}
        </div>
      </details>
      <details className="dd-disclosure" onToggle={event => {
        if (event.currentTarget.open) void gateway.networkDiagnostics().then(result => setReadFailures(result.readFailures ?? [])).catch(() => {});
      }}>
        <summary>
          <span className="dd-disclosure-lead"><SetIconWell tone="warn"><AlertCircleIcon /></SetIconWell><span>读取失败详情</span></span>
          <ChevronDown size={16} />
        </summary>
        <div className="dd-disclosure-body">
          {readFailures?.length ? <ol className="dd-link-history">
            {[...readFailures].reverse().map((entry, index) => <li key={entry.at + ':' + index}>
              <div><b>{routeDisplayLabel(entry.route) || 'Tailscale'}</b>
                <span>{entry.type} · {(entry.durationMs / 1000).toFixed(1)} 秒</span></div>
              <small>{new Date(entry.at).toLocaleString('zh-CN', { hour12: false })} · {entry.message || linkReasons[entry.reason]}</small>
              <p className="dd-desktop-action">手机 {entry.phone || '未知'} · 电脑 {entry.computer}</p>
            </li>)}
          </ol> : readFailures && <p className="dd-desktop-action">暂无读取失败记录。</p>}
        </div>
      </details>
      <details className="dd-disclosure" onToggle={event => {
        if (event.currentTarget.open) void gateway.networkDiagnostics().then(result => {
          setNetworkCounts(result.counts); setHistoryTimings(result.historyTimings ?? []);
        }).catch(() => {});
      }}>
        <summary>
          <span className="dd-disclosure-lead"><SetIconWell tone="dusk"><PulseDiagIcon /></SetIconWell><span>连接诊断</span></span>
          <ChevronDown size={16} />
        </summary>
        <div className="dd-disclosure-body">
          {historyTimings.length > 0 && <><h3>最近读取聊天</h3><ol className="dd-link-history">
            {historyTimings.map(sample => <li key={sample.provider}>
              <div><b>{{codex:'Codex',antigravity:'Antigravity',claude:'Claude'}[sample.provider]}</b>
                <time dateTime={new Date(sample.at).toISOString()}>{new Date(sample.at).toLocaleTimeString('zh-CN', {hour12:false})}</time></div>
              <small>手机排队 {sample.queueMs} ms · 读取和解析 {sample.readMs} ms</small>
            </li>)}
          </ol></>}
          {networkCounts && Object.entries(networkCounts).sort(([left, a], [right, b]) => b - a || left.localeCompare(right)).map(([key, count]) => {
            const [event, route, reason] = key.split(' ');
            const eventLabel: Record<string, string> = { probe_ok: '探测成功', probe_fail: '探测失败', socket_ok: '已建立连接',
              socket_fail: '连接中断', socket_stop: '主动断开', read_fail: '读取中断', write_fail: '写入中断', retry_ok: '重试成功',
              foreground_return: '回到前台', foreground_departure: '切到后台', background_expired: '后台保留到期',
              route_select: '开始选路', resume_reuse: '复用已有连接', resume_reselect: '恢复时重新选路',
              network_changed: '默认网络变化', transport_available: '网络可用', transport_lost: '网络断开',
              route_switch: '切换线路', lan_return_ok: '回切探测成功', lan_return_fail: '回切探测失败',
              heartbeat_ok: '心跳成功', heartbeat_retry: '心跳未回，正在复核', probe_delayed: '心跳调度延迟',
              network_blocked: '系统暂时限制联网', network_unblocked: '联网限制解除',
              bg_service_messaging: '保活服务启动', bg_service_sync: '任务通知服务启动' };
            const reasonLabel: Record<string, string> = { timeout: '超时', dns: '地址解析失败',
              unreachable: '不可达', pin: '证书指纹不符', relay_auth: '中继认证失败', relay_offline: '电脑中继离线',
              rate_limited: '中继限流', io: '网络错误', network_change: '切网取消', manual_reconnect: '手动重新连接' };
            return <div className="dd-set-row dd-set-diag-row" key={key} aria-label={key + ' = ' + count}>
              <small>{[routeDisplayLabel(route), eventLabel[event],
                event === 'route_switch' ? (reason === 'lan' ? '转到局域网' : (reason === 'relay' || reason === '自建中继') ? '转到自建中继' : '转到 Tailscale') : reasonLabel[reason]]
                .filter(Boolean).join(' · ')}</small><span>{count}</span>
            </div>;
          })}
        </div>
      </details>
    </section>

    <h2 className="dd-set-heading">关于</h2>
    <section className="dd-card dd-set-card">
      <div className="dd-set-row">
        <SetIconWell tone="accent"><DuoMark size={18} /></SetIconWell>
        <div className="dd-set-copy"><strong>AgentRelay · 接力</strong>{actions.version && <small>版本 {actions.version}</small>}</div>
      </div>
      <div className="dd-set-row">
        <SetIconWell tone="dusk"><SparkIcon size={17} /></SetIconWell>
        <div className="dd-set-copy"><b>Antigravity</b></div>
        <span className="dd-set-val-muted">{actions.antigravityStatus ?? '暂未接入'}</span>
      </div>
      <div className="dd-set-row">
        <SetIconWell tone="warn"><TerminalIcon size={17} /></SetIconWell>
        <div className="dd-set-copy"><b>Claude Code</b></div>
        <span className="dd-set-val-muted">{actions.claudeStatus ?? '暂未接入'}</span>
      </div>
    </section>
  </div>;
}
