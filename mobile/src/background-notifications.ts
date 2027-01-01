import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core';
import { useEffect, useState } from 'react';
import type { ConversationRef } from './conversation-ref';

export interface BackgroundNotificationsState {
  enabled: boolean;
  batteryOptimizationIgnored: boolean;
  permission: 'granted' | 'prompt' | 'denied';
  running: boolean;
  connected: boolean;
  activeTasks: number;
  pendingApprovals: number;
}

interface BackgroundNotificationsPlugin {
  consumeNotificationTarget(): Promise<{ target?: ConversationRef & { computerId?: string } }>;
  requestIgnoreBatteryOptimization(): Promise<BackgroundNotificationsState>;
  getState(): Promise<BackgroundNotificationsState>;
  setEnabled(options: { enabled: boolean }): Promise<BackgroundNotificationsState>;
  requestNotificationPermission(): Promise<BackgroundNotificationsState>;
  addListener(event: 'stateChanged', handler: (state: BackgroundNotificationsState) => void): Promise<PluginListenerHandle>;
  addListener(event: 'notificationTarget', handler: () => void): Promise<PluginListenerHandle>;
}

export const backgroundNotifications = registerPlugin<BackgroundNotificationsPlugin>('BackgroundNotifications');
const initial: BackgroundNotificationsState = {
  batteryOptimizationIgnored: false, enabled: false, permission: 'prompt', running: false, connected: false,
  activeTasks: 0, pendingApprovals: 0,
};

export function useBackgroundNotifications() {
  const native = Capacitor.getPlatform() === 'android';
  const [state, setState] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!native) return;
    let live = true;
    let observed = false;
    const listener = backgroundNotifications.addListener('stateChanged', next => {
      if (live) { observed = true; setState(next); }
    });
    void backgroundNotifications.getState().then(next => {
      if (live && !observed) setState(next);
    }).catch(() => {});
    return () => {
      live = false;
      void listener.then(handle => handle.remove()).catch(() => {});
    };
  }, [native]);

  async function apply(action: () => Promise<BackgroundNotificationsState>) {
    if (!native || busy) return;
    setBusy(true);
    setError('');
    try {
      setState(await action());
    } catch {
      setError('暂时无法更新后台通知设置。');
    } finally {
      setBusy(false);
    }
  }

  return {
    state, busy, error, supported: native,
    setEnabled: (enabled: boolean) => apply(() => backgroundNotifications.setEnabled({ enabled })),
    requestBatteryExemption: () => apply(backgroundNotifications.requestIgnoreBatteryOptimization),
    requestPermission: () => apply(backgroundNotifications.requestNotificationPermission),
    refresh: () => apply(backgroundNotifications.getState),
  };
}
