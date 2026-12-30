import React from 'react';
import {
  BellRing,
  CheckCircle2,
  FolderCog,
  LayoutGrid,
  Moon,
  PlayCircle,
  Smartphone,
  Sun
} from 'lucide-react';
import type { DerivedTaskCounts } from '../state';
import type { WorkbenchNavSection, WorkbenchTheme } from '../types';
import { BrandMark } from './BrandMark';

interface SidebarNavProps {
  activeNav: WorkbenchNavSection;
  onSelectNav: (nav: WorkbenchNavSection) => void;
  counts: DerivedTaskCounts;
  hasAppsWarning: boolean;
  gatewayOnline: boolean;
  theme: WorkbenchTheme;
  onToggleTheme: () => void;
}

interface NavItemConfig {
  id: WorkbenchNavSection;
  label: string;
  shortLabel: string;
  icon: React.ComponentType<{ size?: number; strokeWidth?: number; className?: string }>;
  badge?: number;
  badgeTone?: 'danger' | 'active' | 'neutral';
  dot?: 'warning' | 'online' | 'offline';
}

export const SidebarNav: React.FC<SidebarNavProps> = ({
  activeNav,
  onSelectNav,
  counts,
  hasAppsWarning,
  gatewayOnline,
  theme,
  onToggleTheme
}) => {
  const primaryItems: NavItemConfig[] = [
    {
      id: 'overview',
      label: '工作台',
      shortLabel: '工作台',
      icon: LayoutGrid,
      badge: counts.total,
      badgeTone: 'neutral'
    },
    {
      id: 'needs_me',
      label: '需要我',
      shortLabel: '需要我',
      icon: BellRing,
      badge: counts.needsMe,
      badgeTone: counts.needsMe > 0 ? 'danger' : 'neutral'
    },
    {
      id: 'running',
      label: '运行中',
      shortLabel: '运行中',
      icon: PlayCircle,
      badge: counts.running,
      badgeTone: counts.running > 0 ? 'active' : 'neutral'
    },
    {
      id: 'completed',
      label: '最近完成',
      shortLabel: '完成',
      icon: CheckCircle2,
      badge: counts.completed,
      badgeTone: 'neutral'
    }
  ];

  const systemItems: NavItemConfig[] = [
    {
      id: 'apps',
      label: '应用与路径',
      shortLabel: '应用',
      icon: FolderCog,
      ...(hasAppsWarning ? { dot: 'warning' as const } : {})
    },
    {
      id: 'devices',
      label: '设备与设置',
      shortLabel: '设置',
      icon: Smartphone,
      dot: gatewayOnline ? 'online' : 'offline'
    }
  ];

  const renderItem = (item: NavItemConfig) => {
    const Icon = item.icon;
    const active = activeNav === item.id;
    return (
      <button
        key={item.id}
        type="button"
        className={`wb-nav-item${active ? ' is-active' : ''}`}
        aria-current={active ? 'page' : undefined}
        aria-label={item.label}
        title={item.label}
        data-nav={item.id}
        onClick={() => onSelectNav(item.id)}
      >
        <span className="wb-nav-icon-wrap">
          <Icon size={17} strokeWidth={2} className="wb-nav-icon" />
          {item.dot && <span className={`wb-nav-dot wb-dot-${item.dot}`} aria-hidden="true" />}
        </span>
        <span className="wb-nav-label">{item.label}</span>
        <span className="wb-nav-short-label" aria-hidden="true">
          {item.shortLabel}
        </span>
        {typeof item.badge === 'number' && (
          <span
            className={`wb-nav-badge wb-badge-${item.badgeTone ?? 'neutral'}`}
            data-testid={`nav-count-${item.id}`}
          >
            {item.badge}
          </span>
        )}
      </button>
    );
  };

  return (
    <aside className="wb-sidebar" aria-label="主导航">
      <div className="wb-sidebar-brand">
        <BrandMark size={28} />
        <div className="wb-brand-copy">
          <span className="wb-brand-title">AgentRelay</span>
          <span className="wb-brand-sub">桌面工作台</span>
        </div>
      </div>

      <nav className="wb-nav-group" aria-label="任务视图">
        {primaryItems.map(renderItem)}
      </nav>

      <div className="wb-nav-divider" role="separator" />

      <nav className="wb-nav-group" aria-label="配置与诊断">
        {systemItems.map(renderItem)}
      </nav>

      <div className="wb-sidebar-footer">
        <button
          type="button"
          className="wb-theme-toggle"
          onClick={onToggleTheme}
          aria-label={theme === 'dark' ? '切换为浅色主题' : '切换为深色主题'}
          title={theme === 'dark' ? '切换为浅色主题' : '切换为深色主题'}
          data-testid="theme-toggle"
        >
          {theme === 'dark' ? <Sun size={16} strokeWidth={2} /> : <Moon size={16} strokeWidth={2} />}
          <span className="wb-theme-label">{theme === 'dark' ? '深色模式' : '浅色模式'}</span>
        </button>
      </div>
    </aside>
  );
};
