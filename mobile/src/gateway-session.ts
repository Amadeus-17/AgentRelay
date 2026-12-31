import type { PluginListenerHandle } from '@capacitor/core';
import type { GatewayState } from './gateway';
import { recoverPairingReset } from './pairing-reset';

export interface RouteChangedEvent {
  interrupted?: boolean;
  reason?: string;
  reselect?: boolean;
  managedSwitch?: boolean;
  connectionVersion?: number;
}

const NATIVE_MANAGED_ROUTE_REASONS = new Set([
  'lan_upgrade',
  'remote_roam_standby',
  'roam_timeout_standby',
  'lan_cellular_cutoff',
  'roam_timeout',
  'roam_send_failed',
]);

export function isNativeManagedRouteChange(event: RouteChangedEvent): boolean {
  if (event.reselect === true) return false;
  if (event.reselect === false || event.managedSwitch === true) return true;
  return event.reason !== undefined && NATIVE_MANAGED_ROUTE_REASONS.has(event.reason);
}

export interface GatewaySessionPlugin {
  connect(options?: { reselect?: boolean }): Promise<GatewayState>;
  resumeConnection(): Promise<GatewayState>;
  restorePairing(): Promise<GatewayState>;
  disconnect(options?: { backgroundOnly?: boolean }): Promise<GatewayState>;
  addListener(event: 'connection', handler: (state: GatewayState) => void): Promise<PluginListenerHandle>;
  addListener(event: 'routeChanged', handler: (event: RouteChangedEvent) => void): Promise<PluginListenerHandle>;
}

export interface GatewaySessionApp {
  addListener(event: 'pause' | 'resume', handler: () => void): Promise<PluginListenerHandle>;
}

export interface GatewaySessionDeps {
  plugin: GatewaySessionPlugin;
  app: GatewaySessionApp;
  foregroundSync?: { current: ((timeoutMs?: number, signal?: AbortSignal) => Promise<void>) | undefined };
  pending: { current: boolean };
  actionVersion: { current: number };
  securityBlocked: { current: boolean };
  activity: { current: { foreground: boolean; generation: number } };
  latest: { current: GatewayState | undefined };
  awaitingForegroundSync: { current: boolean };
  setState: (value: GatewayState | ((previous: GatewayState) => GatewayState)) => void;
  setWritesReady: (value: boolean) => void;
  setAwaitingForegroundSync: (value: boolean) => void;
  setMessage: (value: string) => void;
  blockSecurityError: (error: unknown) => boolean;
  onResyncRequired?: () => void;
  setTimeoutFn?: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeoutFn?: (timer: ReturnType<typeof setTimeout> | undefined) => void;
}

export function createGatewaySession(deps: GatewaySessionDeps) {
  const {
    plugin, app, foregroundSync, pending, actionVersion, securityBlocked,
    activity, latest, awaitingForegroundSync, setState, setWritesReady, setAwaitingForegroundSync,
    setMessage, blockSecurityError, onResyncRequired,
    setTimeoutFn = (callback, ms) => globalThis.setTimeout(callback, ms),
    clearTimeoutFn = timer => { if (timer !== undefined) globalThis.clearTimeout(timer); },
  } = deps;

  const isStaleNative = (next: GatewayState) => {
    const previous = latest.current;
    return next.connectionVersion !== undefined && previous?.connectionVersion !== undefined &&
      next.connectionVersion < previous.connectionVersion;
  };
  const applyNative = (next: GatewayState): GatewayState['phase'] => {
    if (isStaleNative(next)) return latest.current!.phase;
    latest.current = next;
    setState(next);
    return next.phase;
  };

  let open = true, refreshing = false, restored = false, reselect = false, refreshQueued = false;
  let routeVersion = 0;
  let lastSyncedConnectionVersion = -1;
  let resume: { generation: number; connected?: GatewayState } | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let backoff = 800;
  let syncAttempt: AbortController | undefined;
  const handles: Promise<PluginListenerHandle>[] = [];
  const clearRetry = () => {
    clearTimeoutFn(timer);
    timer = undefined;
  };
  const resetRetry = () => {
    clearRetry();
    backoff = 800;
  };
  const scheduleRetry = () => {
    if (timer !== undefined || !open || !activity.current.foreground || securityBlocked.current || refreshing || pending.current) return;
    timer = setTimeoutFn(() => {
      timer = undefined;
      void refresh();
    }, backoff);
    backoff = Math.min(15_000, backoff * 2);
  };
  const refresh = async () => {
    if (!open || !activity.current.foreground || securityBlocked.current) return;
    if (refreshing || pending.current) { refreshQueued = true; return; }
    clearRetry();
    refreshQueued = false;
    refreshing = true;
    const generation = activity.current.generation;
    const route = routeVersion;
    const action = actionVersion.current;
    const check = resume?.generation === generation ? resume : undefined;
    const previousVersion = latest.current?.connectionVersion ?? -1;
    const current = () => open && activity.current.foreground && generation === activity.current.generation;
    let phase: GatewayState['phase'] | undefined;
    let syncFailed = false;
    try {
      if (!restored) {
        // Read the local pairing before DNS, auth or WebSocket startup.
        const saved = await plugin.restorePairing();
        if (!current() || pending.current) return;
        recoverPairingReset(saved);
        restored = true;
        setMessage(saved.recoveryReason === 'PAIRING_UNREADABLE' ? '本机配对密钥已失效，请重新扫码配对。原草稿仍保留。'
          : saved.recoveryReason === 'PAIRING_UPGRADE_REQUIRED' ? '请扫描新版电脑的 HTTPS 配对码。同一台电脑通过证书核对后会接回原草稿、图片和待发送记录。' : '');
        setState(saved.origin ? { ...saved, phase: 'connecting' } : saved);
        if (saved.recoveryReason === 'PAIRING_UPGRADE_REQUIRED') securityBlocked.current = true;
        if (saved.phase === 'unpaired') {
          phase = 'unpaired';
          lastSyncedConnectionVersion = -1;
          setAwaitingForegroundSync(false);
          setWritesReady(false);
          return;
        }
      }
      const force = reselect;
      reselect = false;
      const reuse = restored && check !== undefined && !force;
      const gatewayState = await (reuse ? plugin.resumeConnection() : plugin.connect({ reselect: force }));
      if (current() && route === routeVersion && action === actionVersion.current && !pending.current) {
        // A replacement socket can open before its native method's promise reaches the WebView.
        const opened = check?.connected;
        const newer = gatewayState.phase === 'connecting' && gatewayState.connectionVersion !== undefined &&
          opened && opened.connectionVersion !== undefined && opened.connectionVersion > gatewayState.connectionVersion;
        const effective = newer ? opened : gatewayState;
        const needsSync = Boolean(effective.resumeSyncNeeded || gatewayState.resumeSyncNeeded || awaitingForegroundSync.current);
        if (effective.phase === 'connected' && needsSync && !isStaleNative(effective)) {
          setWritesReady(false);
          setAwaitingForegroundSync(true);
        }
        phase = applyNative(effective);
        if (phase === 'connected' && needsSync) {
          setWritesReady(false);
          setAwaitingForegroundSync(true);
          if (!reuse || gatewayState.phase !== 'connected') {
            // A replacement opened during route selection. Have native verify and
            // relinquish its watcher before we re-attach the foreground journal.
            resume = { generation, connected: effective };
            refreshQueued = true;
            return;
          }
          syncAttempt = new AbortController();
          try {
            if (!foregroundSync?.current) throw new Error('对话同步尚未就绪。');
            await foregroundSync.current(effective.route === 'lan' || effective.routeKind === 'lan' ? 5000 : 15_000, syncAttempt.signal);
          } catch (error) { syncFailed = true; throw error; }
          finally { syncAttempt = undefined; }
          if (!current() || route !== routeVersion || action !== actionVersion.current || pending.current) return;
          phase = latest.current?.phase;
          if (phase === 'connected' && check?.connected && check.connected !== effective &&
              (check.connected.connectionVersion ?? -1) > (effective.connectionVersion ?? -1) &&
              check.connected.resumeSyncNeeded) {
            resume = { generation, connected: check.connected };
            refreshQueued = true;
            return;
          }
          lastSyncedConnectionVersion = Math.max(
            lastSyncedConnectionVersion,
            effective.connectionVersion ?? -1,
            latest.current?.connectionVersion ?? -1,
          );
          setAwaitingForegroundSync(false);
        } else if (phase !== 'connected') {
          setAwaitingForegroundSync(false);
        }
        const resumePending = Boolean(resume && resume !== check);
        if (phase === 'connected' && !awaitingForegroundSync.current && !resumePending) setMessage('');
        setWritesReady(phase === 'connected' && !awaitingForegroundSync.current && !resumePending);
      }
    } catch (error) {
      const blocked = open && action === actionVersion.current && !pending.current && blockSecurityError(error);
      if (blocked) {
        setWritesReady(false);
        setAwaitingForegroundSync(false);
        setState(previous => previous.origin ? { ...previous, phase: 'offline' } : previous);
      }
      if (current() && route === routeVersion && action === actionVersion.current && !pending.current) {
        if (!blocked && !restored) setMessage('暂时无法读取本机配对。可重试，或清除失效配对后重新扫码。');
        // A slow journal/snapshot isn't a failed transport. Keep the mounted chat
        // and its in-flight receipts. Re-verify with Android on the retry timer.
        if (syncFailed && !securityBlocked.current && latest.current?.phase === 'connected') {
          setWritesReady(false);
          setAwaitingForegroundSync(true);
          resume = { generation, connected: check?.connected ?? latest.current };
          phase = undefined;
        } else if (!securityBlocked.current && latest.current?.phase === 'connected' &&
          (latest.current.connectionVersion ?? -1) > previousVersion) {
          if (latest.current.resumeSyncNeeded || awaitingForegroundSync.current) {
            setWritesReady(false);
            setAwaitingForegroundSync(true);
            resume = { generation, connected: latest.current };
            refreshQueued = true;
          } else {
            phase = 'connected';
            const resumePending = Boolean(resume && resume !== check);
            setWritesReady(!resumePending);
          }
        } else if (!blocked) {
          setWritesReady(false);
          setAwaitingForegroundSync(false);
          setState(previous => previous.origin ? { ...previous, phase: 'offline' } : previous);
        }
      }
    } finally {
      if (check && resume === check && current() && !pending.current) resume = undefined;
      refreshing = false;
      if (refreshQueued || reselect) void refresh();
      else if (current()) {
        if (phase === 'connected') resetRetry();
        else if (phase !== 'unpaired' && phase !== 'connecting') scheduleRetry();
      }
    }
  };
  handles.push(plugin.addListener('connection', next => {
    if (!open || isStaleNative(next)) return;
    // An onOpen event can precede the promise for an older handshake. A late
    // offline event must not erase the newer onOpen buffered during resume.
    const stagedVersion = resume?.connected?.connectionVersion;
    if (stagedVersion !== undefined && next.connectionVersion !== undefined && next.connectionVersion < stagedVersion) return;
    const foreground = activity.current.foreground;
    if (next.phase === 'connected') {
      if (!foreground || securityBlocked.current) return;
      if (resume) {
        const version = next.connectionVersion;
        if (version !== undefined && version > (resume.connected?.connectionVersion ?? -1)) resume.connected = next;
        if (next.resumeSyncNeeded) {
          setWritesReady(false);
          setAwaitingForegroundSync(true);
        }
        return;
      }
      if (next.resumeSyncNeeded) {
        setWritesReady(false);
        setAwaitingForegroundSync(true);
        applyNative(next);
        resume = { generation: activity.current.generation, connected: next };
        void refresh();
        return;
      }
    } else if (!foreground && next.phase !== 'offline' && next.phase !== 'unpaired') return;
    if (next.phase !== 'connected') {
      syncAttempt?.abort();
      if (resume) resume.connected = undefined;
    }
    const phase = applyNative(next);
    if (phase !== 'connected') setAwaitingForegroundSync(false);
    if (foreground) setWritesReady(phase === 'connected' && !resume && !awaitingForegroundSync.current && !securityBlocked.current);
    if (phase === 'connected') resetRetry();
    else if (phase === 'unpaired') {
      lastSyncedConnectionVersion = -1;
      clearRetry();
    } else if (phase === 'offline') scheduleRetry();
  }));
  handles.push(plugin.addListener('routeChanged', event => {
    const { interrupted, reason, connectionVersion } = event;
    if (reason === 'FRAME_TOO_LARGE') onResyncRequired?.();
    if (securityBlocked.current) return;
    if (isNativeManagedRouteChange(event)) {
      const currentState = latest.current;
      const currentVer = currentState?.connectionVersion;
      const alreadyOpenedReplacement =
        currentState?.phase === 'connected' &&
        currentVer !== undefined &&
        (connectionVersion === undefined ? currentVer > 1 : currentVer >= connectionVersion);
      if (alreadyOpenedReplacement) {
        if (awaitingForegroundSync.current ||
            (resume?.connected?.connectionVersion ?? -1) >= currentVer ||
            lastSyncedConnectionVersion >= currentVer) {
          if (!refreshing && resume) void refresh();
          return;
        }
        setWritesReady(false);
        setAwaitingForegroundSync(true);
        resume = { generation: activity.current.generation, connected: currentState };
        void refresh();
        return;
      }
      if (open) {
        routeVersion++;
        syncAttempt?.abort();
        if (resume) resume.connected = undefined;
        setWritesReady(false);
        setAwaitingForegroundSync(false);
        if (interrupted && currentState?.phase !== 'connecting') {
          setState(current => current.origin ? { ...current, phase: 'offline' } : current);
        }
        resume = { generation: activity.current.generation };
      }
      void refresh();
      return;
    }
    if (interrupted && open) {
      routeVersion++;
      syncAttempt?.abort();
      if (resume) resume.connected = undefined;
      setWritesReady(false);
      setAwaitingForegroundSync(false);
      setState(current => current.origin ? { ...current, phase: 'offline' } : current);
    }
    reselect = true;
    void refresh();
  }));
  const changeForeground = (isActive: boolean) => {
    if (!open || activity.current.foreground === isActive) return;
    const generation = ++activity.current.generation;
    activity.current.foreground = isActive;
    setWritesReady(false);
    if (isActive) {
      if (!securityBlocked.current) resume = { generation };
      void refresh();
      return;
    }
    resume = undefined;
    // Keep the missed-journal requirement across a rapid pause/resume. Cancelling
    // the waiter does not abandon a message or its receipt on the retained socket.
    syncAttempt?.abort();
    clearRetry();
  };
  handles.push(app.addListener('pause', () => changeForeground(false)));
  handles.push(app.addListener('resume', () => changeForeground(true)));
  void refresh();

  return {
    refresh,
    requestResumeSync(connected: GatewayState, generation: number) {
      resume = { generation, connected };
      refreshQueued = true;
    },
    resumeQueuedRefresh(retry = false) {
      if (securityBlocked.current) {
        refreshQueued = false;
        reselect = false;
        clearRetry();
      } else if (refreshQueued || reselect || resume) void refresh();
      else if (retry) scheduleRetry();
    },
    dispose() {
      open = false;
      syncAttempt?.abort();
      clearRetry();
      for (const handle of handles) void handle.then(listener => listener.remove()).catch(() => {});
      void plugin.disconnect().catch(() => {});
    },
  };
}
