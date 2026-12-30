import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core';
import { useEffect, useState } from 'react';
import type { ConversationRef } from './conversation-ref';

export interface BackgroundNotificationsState {
  enabled: boolean;
  persistentConnection: boolean;
  permission: 'granted' | 'prompt' | 'denied';
  running: boolean;
  connected: boolean;
  linkState?: 'connected' | 'checking' | 'reconnecting' | 'blocked';
  activeTasks: number;
  pendingApprovals: number;
  pausedReason?: string;
}

interface BackgroundNotificationsPlugin {
  consumeNotificationTarget(): Promise<{ target?: ConversationRef }>;
  getState(): Promise<BackgroundNotificationsState>;
  setEnabled(options: { enabled: boolean }): Promise<BackgroundNotificationsState>;
  setPersistentConnection(options: { enabled: boolean }): Promise<BackgroundNotificationsState>;
  requestNotificationPermission(): Promise<BackgroundNotificationsState>;
  addListener(event: 'stateChanged', handler: (state: BackgroundNotificationsState) => void): Promise<PluginListenerHandle>;
  addListener(event: 'notificationTarget', handler: () => void): Promise<PluginListenerHandle>;
}

export const backgroundNotifications = registerPlugin<BackgroundNotificationsPlugin>('BackgroundNotifications');
const initial: BackgroundNotificationsState = {
  enabled: false, persistentConnection: false, permission: 'prompt', running: false, connected: false,
  activeTasks: 0, pendingApprovals: 0,
};

export function useBackgroundNotifications() {
  const native = Capacitor.getPlatform() === 'android' || Capacitor.getPlatform() === 'ios';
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
      setError('暂时无法更新后台设置。');
    } finally {
      setBusy(false);
    }
  }

  return {
    state, busy, error, supported: native,
    setEnabled: (enabled: boolean) => apply(() => backgroundNotifications.setEnabled({ enabled })),
    setPersistentConnection: (enabled: boolean) => apply(() => backgroundNotifications.setPersistentConnection({ enabled })),
    requestPermission: () => apply(backgroundNotifications.requestNotificationPermission),
    refresh: () => apply(backgroundNotifications.getState),
  };
}
