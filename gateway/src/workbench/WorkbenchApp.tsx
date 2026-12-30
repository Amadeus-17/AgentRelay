import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AppsPathsPanel } from './components/AppsPathsPanel';
import { DevicesSettingsPanel } from './components/DevicesSettingsPanel';
import { SidebarNav } from './components/SidebarNav';
import { TaskDetailPane, type DetailPaneState } from './components/TaskDetailPane';
import { TaskListPanel } from './components/TaskListPanel';
import { TopStatusBar } from './components/TopStatusBar';
import {
  buildPartialAlertSummary,
  deriveTaskCounts,
  DetailRequestTracker,
  filterTasks,
  VisibilityRefreshController
} from './state';
import { createWorkbenchTransport, type WorkbenchTransport } from './transport';
import type {
  AppBindingKey,
  AppSaveBindingRequest,
  AppsDiscoveryPayload,
  AppVerifyRequest,
  HostInfoPayload,
  WorkbenchAgent,
  WorkbenchLogsResponse,
  WorkbenchNavSection,
  WorkbenchSnapshotResponse,
  WorkbenchTaskItem,
  WorkbenchTheme
} from './types';

const THEME_STORAGE_KEY = 'agentrelay.workbench.theme';

function resolveInitialTheme(): WorkbenchTheme {
  if (typeof window === 'undefined') return 'light';
  try {
    const saved = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (saved === 'light' || saved === 'dark') return saved;
  } catch {
    // Ignore storage restriction
  }
  if (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches) {
    return 'dark';
  }
  return 'light';
}

interface WorkbenchAppProps {
  transport?: WorkbenchTransport;
}

export const WorkbenchApp: React.FC<WorkbenchAppProps> = ({ transport: injectedTransport }) => {
  const transportRef = useRef<WorkbenchTransport | null>(null);
  if (!transportRef.current) {
    transportRef.current = injectedTransport ?? createWorkbenchTransport();
  }
  const transport = transportRef.current;

  const [theme, setTheme] = useState<WorkbenchTheme>(resolveInitialTheme);
  const [nav, setNav] = useState<WorkbenchNavSection>('overview');
  const [agentFilter, setAgentFilter] = useState<WorkbenchAgent | 'all'>('all');
  const [searchQuery, setSearchQuery] = useState('');

  const [hostInfo, setHostInfo] = useState<HostInfoPayload | null>(null);
  const [snapshot, setSnapshot] = useState<WorkbenchSnapshotResponse | null>(null);
  const [gatewayOnline, setGatewayOnline] = useState(true);
  const [gatewayError, setGatewayError] = useState<string | null>(null);
  const [lastSuccessAt, setLastSuccessAt] = useState<string | null>(null);
  const [initialLoading, setInitialLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);

  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [detailState, setDetailState] = useState<DetailPaneState>({
    status: 'idle',
    identityKey: null,
    data: null,
    error: null
  });
  const [launchNotice, setLaunchNotice] = useState<string | null>(null);
  const [launchingTask, setLaunchingTask] = useState(false);

  const [discovery, setDiscovery] = useState<AppsDiscoveryPayload | null>(null);
  const [scanningApps, setScanningApps] = useState(false);
  const appsScannedOnceRef = useRef(false);

  const [logs, setLogs] = useState<WorkbenchLogsResponse | null>(null);
  const [loadingLogs, setLoadingLogs] = useState(false);
  const [deviceActionBusy, setDeviceActionBusy] = useState<string | null>(null);
  const [deviceActionNotice, setDeviceActionNotice] = useState<string | null>(null);
  const [startingGateway, setStartingGateway] = useState(false);

  const listScrollRef = useRef<HTMLDivElement | null>(null);
  const detailTrackerRef = useRef<DetailRequestTracker>(new DetailRequestTracker());
  const refreshControllerRef = useRef<VisibilityRefreshController | null>(null);
  const selectedKeyRef = useRef<string | null>(null);
  selectedKeyRef.current = selectedKey;

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, theme);
    } catch {
      // Ignore storage restriction
    }
  }, [theme]);

  const fetchSnapshotOnce = useCallback(
    async ({ fresh }: { fresh: boolean }) => {
      const savedScrollTop = listScrollRef.current?.scrollTop ?? null;
      setRefreshing(true);
      try {
        const res = await transport.getSnapshot({ fresh });
        if (res && res.ok !== false) {
          setSnapshot(res);
          setGatewayOnline(res.gateway?.online !== false);
          setGatewayError(res.gateway?.error ?? null);
          setLastSuccessAt(res.generatedAt || new Date().toISOString());
        } else {
          setGatewayOnline(false);
          setGatewayError(res?.error || '网关返回异常状态');
        }
      } catch (err) {
        setGatewayOnline(false);
        setGatewayError(err instanceof Error ? err.message : '无法连接到本机网关');
      } finally {
        setInitialLoading(false);
        setRefreshing(false);
        if (savedScrollTop !== null && listScrollRef.current) {
          requestAnimationFrame(() => {
            if (listScrollRef.current) {
              listScrollRef.current.scrollTop = savedScrollTop;
            }
          });
        }
      }
    },
    [transport]
  );

  const loadTaskDetail = useCallback(
    async (task: WorkbenchTaskItem, options?: { preserveBody?: boolean }) => {
      const { seq, signal } = detailTrackerRef.current.begin(task.identityKey);
      setLaunchNotice(null);

      setDetailState(prev => {
        const keepSameBody =
          Boolean(options?.preserveBody) &&
          prev.identityKey === task.identityKey &&
          prev.data !== null;
        return {
          status: 'loading',
          identityKey: task.identityKey,
          data: keepSameBody ? prev.data : null,
          error: null
        };
      });

      try {
        const data = await transport.getTaskDetail(
          { agent: task.agent, id: task.id, scope: task.scope ?? null },
          signal
        );
        if (!detailTrackerRef.current.isCurrent(seq, task.identityKey)) {
          return;
        }
        setDetailState({
          status: 'ready',
          identityKey: task.identityKey,
          data,
          error: null
        });
      } catch (err) {
        if ((err as Error)?.name === 'AbortError') {
          return;
        }
        if (!detailTrackerRef.current.isCurrent(seq, task.identityKey)) {
          return;
        }
        setDetailState({
          status: 'error',
          identityKey: task.identityKey,
          data: null,
          error: err instanceof Error ? err.message : '读取会话详情失败'
        });
      }
    },
    [transport]
  );

  const scanApps = useCallback(
    async (force = false) => {
      setScanningApps(true);
      try {
        const res = await transport.scanApps({ force });
        setDiscovery(res);
      } catch (err) {
        setDiscovery(prev =>
          prev ?? {
            ok: false,
            scannedAt: null,
            error: err instanceof Error ? err.message : '扫描应用失败',
            apps: {
              codex: {
                app: 'codex',
                label: 'Codex Desktop',
                bindingStatus: 'not_found',
                discovered: false,
                pathVerified: false,
                bindingSaved: false,
                processRunning: false,
                bridgeConnected: false,
                sessionsReadable: false,
                candidates: []
              },
              antigravity: {
                app: 'antigravity',
                label: 'Antigravity',
                bindingStatus: 'not_found',
                discovered: false,
                pathVerified: false,
                bindingSaved: false,
                processRunning: false,
                bridgeConnected: false,
                sessionsReadable: false,
                candidates: []
              },
              claude: {
                app: 'claude',
                label: 'Claude',
                bindingStatus: 'not_found',
                discovered: false,
                pathVerified: false,
                bindingSaved: false,
                processRunning: false,
                bridgeConnected: false,
                sessionsReadable: false,
                candidates: []
              }
            }
          }
        );
      } finally {
        setScanningApps(false);
      }
    },
    [transport]
  );

  const refreshLogs = useCallback(async () => {
    setLoadingLogs(true);
    try {
      const res = await transport.getLogs(200);
      setLogs(res);
    } catch (err) {
      setLogs({
        ok: false,
        lines: [],
        error: err instanceof Error ? err.message : '无法读取网关日志（网关可能离线）'
      });
    } finally {
      setLoadingLogs(false);
    }
  }, [transport]);

  useEffect(() => {
    const intervalMs = window.__AGENTRELAY_WORKBENCH_CONFIG__?.refreshIntervalMs ?? 5000;
    const controller = new VisibilityRefreshController({
      intervalMs,
      debounceMs: 150,
      fetchFn: fetchSnapshotOnce,
      isInitiallyVisible: typeof document === 'undefined' ? true : !document.hidden
    });
    refreshControllerRef.current = controller;

    void transport
      .getHostInfo()
      .then(info => {
        setHostInfo(info);
        if (info.gatewayOnline === false) {
          setGatewayOnline(false);
          if (info.gatewayError) setGatewayError(info.gatewayError);
        }
      })
      .catch(() => {
        // Ignore optional host info failure
      });

    controller.start();

    const unsubscribe = transport.subscribe(event => {
      if (event.event === 'gateway_changed') {
        controller.trigger({ fresh: false, immediate: false });
      } else if (event.event === 'visibility_changed') {
        const visible = event.data?.visible !== false;
        controller.setHostVisible(visible);
        transport.setStreamActive(visible && !document.hidden);
      } else if (event.event === 'host_status' && event.data) {
        setHostInfo(prev => ({ mode: transport.mode, ...(prev || {}), ...event.data }));
        if (typeof event.data.gatewayOnline === 'boolean') {
          setGatewayOnline(event.data.gatewayOnline);
          if (event.data.gatewayOnline) {
            controller.trigger({ fresh: true, immediate: true });
          }
        }
        if (event.data.gatewayError !== undefined) {
          setGatewayError(event.data.gatewayError ?? null);
        }
      }
    });

    const onVisibilityChange = () => {
      const visible = !document.hidden;
      controller.setDocumentVisible(visible);
      transport.setStreamActive(visible && controller.isVisible);
    };
    document.addEventListener('visibilitychange', onVisibilityChange);

    // Kick off non-blocking background app discovery once so warning dot & Apps panel are ready even if gateway is offline
    if (!appsScannedOnceRef.current) {
      appsScannedOnceRef.current = true;
      void scanApps(false);
    }

    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      unsubscribe();
      controller.dispose();
      detailTrackerRef.current.clear();
      if (!injectedTransport) {
        transport.dispose();
      }
    };
  }, [fetchSnapshotOnce, injectedTransport, scanApps, transport]);

  useEffect(() => {
    if (nav === 'devices' && !logs && !loadingLogs) {
      void refreshLogs();
    }
  }, [nav, logs, loadingLogs, refreshLogs]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && drawerOpen) {
        setDrawerOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [drawerOpen]);

  const allTasks = snapshot?.tasks ?? [];
  const counts = useMemo(() => deriveTaskCounts(allTasks), [allTasks]);

  const filteredTasks = useMemo(
    () => filterTasks(allTasks, { nav, agent: agentFilter, query: searchQuery }),
    [allTasks, nav, agentFilter, searchQuery]
  );

  const selectedTask = useMemo(() => {
    if (!selectedKey) return null;
    return allTasks.find(t => t.identityKey === selectedKey) ?? null;
  }, [allTasks, selectedKey]);

  const partialAlert = useMemo(
    () => buildPartialAlertSummary(snapshot, gatewayOnline, gatewayError),
    [snapshot, gatewayOnline, gatewayError]
  );

  const hasAppsWarning = useMemo(() => {
    if (!discovery) return false;
    if (discovery.configWarning) return true;
    return (
      discovery.apps.codex.bindingStatus === 'invalid' ||
      discovery.apps.antigravity.bindingStatus === 'invalid' ||
      discovery.apps.claude.bindingStatus === 'invalid'
    );
  }, [discovery]);

  const handleSelectTask = useCallback(
    (task: WorkbenchTaskItem) => {
      const sameTask = selectedKeyRef.current === task.identityKey;
      setSelectedKey(task.identityKey);
      setDrawerOpen(true);
      void loadTaskDetail(task, { preserveBody: sameTask });
    },
    [loadTaskDetail]
  );

  const handleToggleAgentFilter = useCallback((agent: WorkbenchAgent) => {
    setAgentFilter(prev => (prev === agent ? 'all' : agent));
  }, []);

  const handleClearFilters = useCallback(() => {
    setAgentFilter('all');
    setSearchQuery('');
  }, []);

  const handleManualRefresh = useCallback(() => {
    if (nav === 'apps') {
      void scanApps(true);
      return;
    }
    if (nav === 'devices') {
      void refreshLogs();
    }
    refreshControllerRef.current?.trigger({ fresh: true, immediate: true });
    if (selectedTask) {
      void loadTaskDetail(selectedTask, { preserveBody: true });
    }
  }, [nav, scanApps, refreshLogs, selectedTask, loadTaskDetail]);

  const handleStartGateway = useCallback(async () => {
    setStartingGateway(true);
    setDeviceActionBusy('start');
    setDeviceActionNotice(null);
    try {
      const res = await transport.startGateway();
      setDeviceActionNotice(res.ok ? res.message || '网关启动命令已发送，正在刷新状态…' : res.error || '启动网关失败');
      if (res.ok) {
        refreshControllerRef.current?.trigger({ fresh: true, immediate: true });
      }
    } finally {
      setStartingGateway(false);
      setDeviceActionBusy(null);
    }
  }, [transport]);

  const handleStopGateway = useCallback(async () => {
    setDeviceActionBusy('stop');
    setDeviceActionNotice(null);
    try {
      const res = await transport.stopGateway();
      setDeviceActionNotice(res.ok ? res.message || '网关已停止。' : res.error || '停止网关失败');
      if (res.ok) {
        setGatewayOnline(false);
      }
    } finally {
      setDeviceActionBusy(null);
    }
  }, [transport]);

  const handleLaunchForTask = useCallback(
    async (task: WorkbenchTaskItem) => {
      setLaunchingTask(true);
      setLaunchNotice(null);
      try {
        const res = await transport.launchApp({
          app: task.openHint?.app || task.agent,
          taskId: task.id,
          workspace: task.workspace ?? null,
          scope: task.scope ?? null
        });
        setLaunchNotice(res.ok ? res.message || '已请求打开/定位原软件。' : res.error || '未能自动定位原软件，请手动切换。');
      } finally {
        setLaunchingTask(false);
      }
    },
    [transport]
  );

  const handleSaveAppBinding = useCallback(
    async (req: AppSaveBindingRequest) => {
      const res = await transport.saveAppBinding(req);
      if (res.discovery) {
        setDiscovery(res.discovery);
      } else if (res.ok) {
        await scanApps(true);
      }
      return res;
    },
    [transport, scanApps]
  );

  const handleResetAppAuto = useCallback(
    async (app: AppBindingKey) => {
      const res = await transport.resetAppAuto({ app });
      if (res.discovery) {
        setDiscovery(res.discovery);
      } else if (res.ok) {
        await scanApps(true);
      }
      return res;
    },
    [transport, scanApps]
  );

  const handleVerifyApp = useCallback(
    (req: AppVerifyRequest) => transport.verifyAppPath(req),
    [transport]
  );

  const handleBrowseApp = useCallback(
    (app: AppBindingKey, currentPath?: string) =>
      transport.browseAppPath({ app, ...(currentPath ? { currentPath } : {}) }),
    [transport]
  );

  const handleLaunchApp = useCallback(
    (app: AppBindingKey) => transport.launchApp({ app }),
    [transport]
  );

  const isTaskView = nav === 'overview' || nav === 'needs_me' || nav === 'running' || nav === 'completed';

  return (
    <div className="wb-shell" data-theme={theme} data-nav={nav}>
      <SidebarNav
        activeNav={nav}
        onSelectNav={nextNav => {
          setNav(nextNav);
          if (nextNav === 'apps' && !discovery && !scanningApps) {
            void scanApps(false);
          }
        }}
        counts={counts}
        hasAppsWarning={hasAppsWarning}
        gatewayOnline={gatewayOnline}
        theme={theme}
        onToggleTheme={() => setTheme(prev => (prev === 'dark' ? 'light' : 'dark'))}
      />

      <div className="wb-main-column">
        <TopStatusBar
          gatewayOnline={gatewayOnline}
          gatewayInfo={snapshot?.gateway ?? (hostInfo ? { port: hostInfo.gatewayPort ?? null } : null)}
          lastSuccessAt={lastSuccessAt}
          refreshing={refreshing || (nav === 'apps' && scanningApps)}
          startingGateway={startingGateway}
          providers={snapshot?.providers ?? []}
          activeAgent={agentFilter}
          showProviderCards={isTaskView}
          onRefresh={handleManualRefresh}
          onStartGateway={() => void handleStartGateway()}
          onToggleAgentFilter={handleToggleAgentFilter}
        />

        <main className="wb-workspace-body">
          {isTaskView ? (
            <div className={`wb-split-layout${drawerOpen && selectedTask ? ' has-drawer-open' : ''}`}>
              <TaskListPanel
                nav={nav}
                tasks={filteredTasks}
                totalUnfilteredCount={allTasks.length}
                selectedKey={selectedKey}
                agentFilter={agentFilter}
                query={searchQuery}
                partialAlert={partialAlert}
                initialLoading={initialLoading}
                onSelectTask={handleSelectTask}
                onChangeAgentFilter={setAgentFilter}
                onChangeQuery={setSearchQuery}
                onClearFilters={handleClearFilters}
                onStartGateway={() => void handleStartGateway()}
                onGoToApps={() => setNav('apps')}
                listScrollRef={listScrollRef}
              />

              {drawerOpen && selectedTask && (
                <div
                  className="wb-drawer-backdrop"
                  aria-hidden="true"
                  onClick={() => setDrawerOpen(false)}
                />
              )}

              <TaskDetailPane
                selectedTask={selectedTask}
                detail={detailState}
                launchNotice={launchNotice}
                launching={launchingTask}
                onRefreshDetail={() => {
                  if (selectedTask) void loadTaskDetail(selectedTask, { preserveBody: true });
                }}
                onLaunchApp={task => void handleLaunchForTask(task)}
                onCloseDrawer={() => setDrawerOpen(false)}
              />
            </div>
          ) : nav === 'apps' ? (
            <AppsPathsPanel
              discovery={discovery}
              scanning={scanningApps}
              gatewayOnline={gatewayOnline}
              optionalCapabilities={snapshot?.optionalCapabilities}
              onScan={scanApps}
              onBrowse={handleBrowseApp}
              onVerify={handleVerifyApp}
              onSaveBinding={handleSaveAppBinding}
              onResetAuto={handleResetAppAuto}
              onLaunch={handleLaunchApp}
              onCopyPath={text => transport.copyText(text)}
              onOpenClaudeDialog={() => transport.openClaudeDialog()}
            />
          ) : (
            <DevicesSettingsPanel
              gatewayOnline={gatewayOnline}
              gatewayInfo={snapshot?.gateway ?? null}
              devices={snapshot?.devices ?? []}
              logs={logs}
              loadingLogs={loadingLogs}
              actionBusy={deviceActionBusy}
              actionNotice={deviceActionNotice}
              onStartGateway={() => void handleStartGateway()}
              onStopGateway={() => void handleStopGateway()}
              onOpenManager={() =>
                void transport
                  .openManager()
                  .then(res => setDeviceActionNotice(res.message || res.error || null))
              }
              onOpenPhonePreview={() =>
                void transport
                  .openPhonePreview()
                  .then(res => setDeviceActionNotice(res.message || res.error || null))
              }
              onOpenLogsFolder={() =>
                void transport
                  .openLogsFolder()
                  .then(res => setDeviceActionNotice(res.message || res.error || null))
              }
              onRefreshLogs={() => void refreshLogs()}
            />
          )}
        </main>
      </div>
    </div>
  );
};
