// Small inline icon set (stroke icons, 24px grid). currentColor everywhere.
import { useId, type SVGProps } from 'react';

type IconProps = SVGProps<SVGSVGElement> & { size?: number };

function base({ size = 20, ...rest }: IconProps) {
  return {
    width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
    strokeWidth: 1.8, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const,
    'aria-hidden': true, ...rest,
  };
}

export const SidebarIcon = (p: IconProps) => <svg {...base(p)}><rect x="3.5" y="4.5" width="17" height="15" rx="3" /><path d="M9.5 4.5v15" /></svg>;
export const SunIcon = (p: IconProps) => <svg {...base(p)}><circle cx="12" cy="12" r="4" /><path d="M12 3v2M12 19v2M3 12h2M19 12h2M5.6 5.6 7 7M17 17l1.4 1.4M5.6 18.4 7 17M17 7l1.4-1.4" /></svg>;
export const MoonIcon = (p: IconProps) => <svg {...base(p)}><path d="M20 14.2A8 8 0 0 1 9.8 4 8 8 0 1 0 20 14.2z" /></svg>;
export const HomeIcon = (p: IconProps) => <svg {...base(p)}><path d="M4 11.2 12 4.5l8 6.7" /><path d="M6.2 9.6V19h11.6V9.6" /><path d="M10 19v-4.5h4V19" /></svg>;
export const PlusIcon = (p: IconProps) => <svg {...base(p)}><path d="M12 5v14M5 12h14" /></svg>;
export const MicIcon = (p: IconProps) => <svg {...base(p)}><rect x="8.5" y="2.5" width="7" height="12" rx="3.5" /><path d="M5 10.5v.5a7 7 0 0 0 14 0v-.5M12 18v3.5M9 21.5h6" /></svg>;
export const CloseVoiceIcon = (p: IconProps) => <svg {...base(p)}><path d="m6 6 12 12M6 18 18 6" /></svg>;
export const SendIcon = (p: IconProps) => <svg {...base(p)}><path d="M12 19V5" /><path d="m6 11 6-6 6 6" /></svg>;
export const StopIcon = (p: IconProps) => <svg {...base(p)}><rect x="7" y="7" width="10" height="10" rx="2" fill="currentColor" stroke="none" /></svg>;
export const ChevronRight = (p: IconProps) => <svg {...base(p)}><path d="m9 6 6 6-6 6" /></svg>;
export const ChevronDown = (p: IconProps) => <svg {...base(p)}><path d="m6 9 6 6 6-6" /></svg>;
export const ChevronLeft = (p: IconProps) => <svg {...base(p)}><path d="m15 6-6 6 6 6" /></svg>;
export const FolderIcon = (p: IconProps) => <svg {...base(p)}><path d="M3.5 7.5a2 2 0 0 1 2-2h4l2 2h7a2 2 0 0 1 2 2v7.5a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z" /></svg>;
export const SettingsIcon = (p: IconProps) => <svg {...base(p)}><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z" /></svg>;
export const ScanIcon = (p: IconProps) => <svg {...base(p)}><path d="M4 8V6a2 2 0 0 1 2-2h2M16 4h2a2 2 0 0 1 2 2v2M20 16v2a2 2 0 0 1-2 2h-2M8 20H6a2 2 0 0 1-2-2v-2" /><path d="M7 12h10" /></svg>;
export const SearchIcon = (p: IconProps) => <svg {...base(p)}><circle cx="11" cy="11" r="6.5" /><path d="m20 20-4.2-4.2" /></svg>;
export const CloseIcon = (p: IconProps) => <svg {...base(p)}><path d="M6 6l12 12M18 6 6 18" /></svg>;
export const DownloadIcon = (p: IconProps) => <svg {...base(p)}><path d="M12 3v12m-4-4 4 4 4-4M5 16v4h14v-4" /></svg>;
export const BrainIcon = (p: IconProps) => <svg {...base(p)}><path d="M9 4.5a3 3 0 0 0-3 3v.3A3 3 0 0 0 4.5 13a3 3 0 0 0 2 4.6A2.5 2.5 0 0 0 9 19.5h.5V4.5z" /><path d="M15 4.5a3 3 0 0 1 3 3v.3a3 3 0 0 1 1.5 5.2 3 3 0 0 1-2 4.6 2.5 2.5 0 0 1-2.5 1.9h-.5V4.5z" /></svg>;
export const TerminalIcon = (p: IconProps) => <svg {...base(p)}><rect x="3.5" y="4.5" width="17" height="15" rx="3" /><path d="m7.5 10 2.5 2-2.5 2M12.5 15h4" /></svg>;
export const FileIcon = (p: IconProps) => <svg {...base(p)}><path d="M7 3.5h6.5L18 8v11.5a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1v-15a1 1 0 0 1 1-1z" /><path d="M13 3.5V8h5" /></svg>;
export const PaperclipIcon = (p: IconProps) => <svg {...base(p)}><path d="m21 11.5-8.8 8.8a5 5 0 0 1-7.1-7.1l9.2-9.2a3.3 3.3 0 0 1 4.7 4.7l-9.2 9.2a1.7 1.7 0 0 1-2.4-2.4l8.1-8.1" /></svg>;
export const SparkIcon = (p: IconProps) => <svg {...base(p)}><path d="M12 3.5 13.8 10 20.5 12l-6.7 2-1.8 6.5-1.8-6.5L3.5 12l6.7-2z" /></svg>;
export const ShieldIcon = (p: IconProps) => <svg {...base(p)}><path d="M12 3.5 19 6v5.5c0 4.3-3 7.4-7 9-4-1.6-7-4.7-7-9V6z" /><path d="m9 12 2 2 4-4" /></svg>;
export const QueueIcon = (p: IconProps) => <svg {...base(p)}><path d="M5 7h10M5 12h10M5 17h6" /><path d="m17 14 3 3-3 3" /></svg>;
export const SteerIcon = (p: IconProps) => <svg {...base(p)}><path d="M5 19c0-6 4-10 12-10" /><path d="m13.5 5 3.5 4-3.5 4" /></svg>;
export const RefreshIcon = (p: IconProps) => <svg {...base(p)}><path d="M19.5 12a7.5 7.5 0 1 1-2.2-5.3" /><path d="M19.5 4.5V9H15" /></svg>;
export const LinkChatIcon = (p: IconProps) => <svg {...base(p)}><path d="M4.5 6.5h11a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2H9l-3.5 3v-3h-1a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2Z" /><path d="M17.5 9.5h2a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-1v2.5l-3-2.5H11" /></svg>;
export const SelectTextIcon = (p: IconProps) => <svg {...base(p)}><path d="M5 7h10M5 12h7M5 17h6" /><path d="M17 10v9M15 10h4M15 19h4" /></svg>;

/** AgentRelay's two forward chevrons. */
export function DuoMark({ size = 40 }: { size?: number }) {
  const id = useId();
  const back = `${id}-back`;
  const front = `${id}-front`;
  return <svg width={size} height={size} viewBox="20 20 68 68"
    fill="none" strokeWidth="10" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <defs>
      <linearGradient id={back} x1="0" y1="0" x2="1" y2="1">
        <stop offset="0" stopColor="#B4A9F5" /><stop offset="1" stopColor="#6D5BD0" />
      </linearGradient>
      <linearGradient id={front} x1="0" y1="0" x2="1" y2="1">
        <stop offset="0" stopColor="#7DB3FF" /><stop offset="1" stopColor="#2563EB" />
      </linearGradient>
    </defs>
    <path d="M35 33L54 54L35 75" stroke={`url(#${back})`} opacity="0.92" />
    <path d="M54 33L73 54L54 75" stroke={`url(#${front})`} />
  </svg>;
}

/** Generic, non-branded glyphs for the two agents. */
export function AgentGlyph({ agent, size = 22 }: { agent: 'codex' | 'antigravity' | 'claude' | 'chatgpt'; size?: number }) {
  if (agent === 'chatgpt') return <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true"
    fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round">
    <path d="M21 11a9 9 0 0 1-12 8.5L3 21l1.5-5A9 9 0 1 1 21 11Z" /><path d="M8 10h8m-8 4h5" />
  </svg>;
  if (agent === 'claude') return <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true"
    fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round">
    <path d="M12 4v16M4 12h16M6 6l12 12M6 18 18 6M9 5l6 14M5 15l14-6" />
  </svg>;
  if (agent === 'codex') {
    return <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
      <path d="m7 9 3 3-3 3" /><path d="M12.5 15.5H17" />
    </svg>;
  }
  return <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
    <path d="M12 4 19.5 18h-15z" /><path d="M9.2 13.5h5.6" />
  </svg>;
}
