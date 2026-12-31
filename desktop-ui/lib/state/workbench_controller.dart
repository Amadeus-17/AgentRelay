// Visibility-aware, non-overlapping state controller for AgentRelay Desktop Workbench.
// Handles:
// - 5s incremental polling paused when hidden (document.hidden / host visibility_changed)
// - Monotonic DetailRequestTracker (D03) discarding stale task details on rapid switching
// - Fingerprint-driven silent detail refresh when the selected visible task advances
// - Complete-snapshot removal cleanup vs partial-snapshot unverified preservation
// - Offline-capable Apps & Paths scanning, verification, binding, reset, launch
// - Devices & Settings gateway controls & redacted logs

import 'dart:async';
import 'dart:convert';

import 'package:flutter/material.dart';

import '../bridge/workbench_bridge.dart';
import '../desktop/desktop_layout_state.dart';
import '../models/workbench_models.dart';
import '../theme/accent.dart';
import 'workbench_semantics.dart';

class WorkbenchController extends ChangeNotifier {
  WorkbenchController({
    WorkbenchBridge? bridge,
    this.pollInterval = const Duration(seconds: 5),
    this.autoStart = true,
  }) : bridge = bridge ?? createWorkbenchBridge() {
    if (this.bridge is NetworkBridge) section = DesktopSection.gateway;
    _loadLocalPrefs();
    if (autoStart) {
      start();
    }
  }

  final WorkbenchBridge bridge;
  final Duration pollInterval;
  final bool autoStart;

  // Layout & appearance (adapted from upstream desktop_layout_state.dart)
  DesktopSection section = DesktopSection.tasks;
  bool get managing => section != DesktopSection.tasks;
  Map<String, dynamic>? networkConfig;
  List<Map<String, dynamic>> relayNodes = const [];
  bool get relayReady => snapshot?.gateway.relayReady == true;
  int get relayConnectedCount => snapshot?.gateway.relayConnectedCount ?? 0;
  WorkbenchSnapshot? _taskCache;
  WorkbenchSnapshot? _statusCache;
  int _viewGeneration = 0;
  bool _hostReady = false;
  bool get canConfigureNetwork => _hostReady && !hostInfo.previewMode &&
      bridge is NetworkBridge && bridge.mode == 'webview2' && gatewayOnline && networkConfig != null;
  Future<Map<String,dynamic>> manageNetwork(NetworkAction action, [Map<String,dynamic> fields = const {}]) async {
    if (!canConfigureNetwork || !isVisible) return {'ok':false,'error':'仅限本机已连接的工作台。'};
    try {
      final result = await (bridge as NetworkBridge).network(action,payload:fields);
      if (!_disposed && (action==NetworkAction.device || action==NetworkAction.apply || result['code']=='revision_conflict')) {
        triggerSnapshotRefresh(fresh:true,immediate:true);
      }
      return result;
    } catch (_) {
      return {'ok':false,'error':'网关未确认结果，请刷新后检查。'};
    }
  }

  Future<WorkbenchSnapshot> _readStatus() async {
    final data=await (bridge as NetworkBridge).network(NetworkAction.read);
    if (data['ok']!=true || data['gateway'] is! Map || data['network'] is! Map){
      throw StateError(data['error']?.toString()??'网关诊断不可用，请检查本机网关版本。');
    }
    final snap=WorkbenchSnapshot.fromJson(data);
    networkConfig=Map<String,dynamic>.unmodifiable(data['network'] as Map);
    final rawRelays = data['relayNodes'];
    relayNodes = rawRelays is List
        ? List<Map<String, dynamic>>.unmodifiable(
            rawRelays.whereType<Map>().map(
                  (e) => Map<String, dynamic>.unmodifiable(
                    e.map((k, v) => MapEntry(k.toString(), v)),
                  ),
                ),
          )
        : const [];
    return snap;
  }

  DesktopLayout layout = const DesktopLayout();
  ThemeMode themeMode = ThemeMode.light;
  AppAccent accent = AppAccent.mist;

  // Task filtering & selection
  TaskListFilter statusFilter = TaskListFilter.all;
  WorkbenchAgent? agentFilter;
  String searchQuery = '';
  String? selectedIdentityKey;
  bool inspectorOpen = true;
  int inspectorTabIndex = 0; // 0 = 轨迹 (DEFAULT), 1 = 信息, 2 = 环境与路径
  bool selectedTaskUnverified = false;
  String? selectedTaskUnverifiedReason;

  // Per-thread isolated composer drafts, anti-duplicate send/stop state, and notices
  final Map<String, String> _draftsByIdentityKey = <String, String>{};
  final Map<String, List<Map<String,String>>> _draftImages = {};
  List<Map<String,String>> imagesFor(String key) => _draftImages[key] ?? const [];

  void updateImages(String key, List<Map<String,String>> files) {
    if (_disposed || isSending(key) || isStopping(key)) return;
    if (files.isEmpty) {
      _draftImages.remove(key);
    } else {
      _draftImages[key] = List.unmodifiable(files);
    }
    _pendingSendOps.remove(key);
    _composerNoticesByKey.remove(key);
    _composerErrorsByKey.remove(key);
    notifyListeners();
  }
  final Set<String> _sendingKeys = <String>{};
  final Set<String> _stoppingKeys = <String>{};
  final Map<String, ({String opId, String fingerprint})> _pendingSendOps = {};
  final Map<String, ({String opId, String fingerprint})> _pendingStopOps = {};
  final Map<String, String> _composerErrorsByKey = <String, String>{};
  final Map<String, String> _composerNoticesByKey = <String, String>{};
  final Map<String, int> _draftVersionByKey = <String, int>{};

  // Host & snapshot state
  HostInfoPayload hostInfo = const HostInfoPayload(mode: 'http');
  WorkbenchSnapshot? snapshot;
  bool loadingSnapshot = false;
  bool refreshingSnapshot = false;
  bool gatewayOnline = true;
  String? gatewayError;
  DateTime? lastSuccessAt;

  // Task detail state (guarded by monotonic DetailRequestTracker — D03)
  final DetailRequestTracker _detailTracker = DetailRequestTracker();
  WorkbenchTaskDetail? taskDetail;
  bool loadingDetail = false;
  String? detailError;
  WorkbenchTaskItem? _lastSelectedTask;
  String? _selectedTaskFingerprint;
  bool _detailRefreshInFlight = false;
  WorkbenchTaskItem? _queuedSilentDetailTask;

  // Apps & Paths state (works even when gateway offline!)
  AppsDiscoveryPayload? _rawDiscovery;
  AppsDiscoveryPayload? discovery;
  bool scanningApps = false;
  bool _appsScannedOnce = false;
  bool? _lastKnownGatewayOnline;

  // Devices & Logs state
  WorkbenchLogs? logs;
  bool loadingLogs = false;
  String? gatewayActionBusy;
  String? gatewayActionNotice;

  // Visibility & non-overlapping polling guards
  bool _documentVisible = true;
  bool _hostVisible = true;
  bool _started = false;
  bool _disposed = false;
  bool _snapshotInFlight = false;
  bool _pendingRefresh = false;
  bool _pendingFresh = false;
  Timer? _pollTimer;
  Timer? _debounceTimer;
  void Function()? _unsubscribe;

  bool get isVisible => _documentVisible && _hostVisible && !_disposed;

  List<WorkbenchTaskItem> get filteredTasks {
    final all = snapshot?.tasks ?? const <WorkbenchTaskItem>[];
    return filterTasks(
      all,
      statusFilter: statusFilter,
      agentFilter: agentFilter,
      query: searchQuery,
    );
  }

  WorkbenchTaskItem? get selectedTask {
    final key = selectedIdentityKey;
    if (key == null) return null;
    final tasks = snapshot?.tasks ?? const <WorkbenchTaskItem>[];
    for (final t in tasks) {
      if (t.identityKey == key) return t;
    }
    if (selectedTaskUnverified && _lastSelectedTask?.identityKey == key) {
      return _lastSelectedTask;
    }
    return null;
  }

  int get needsMeCount {
    final tasks = snapshot?.tasks ?? const <WorkbenchTaskItem>[];
    return tasks.where((t) => resolveEffectiveTaskGroup(t) == WorkbenchTaskGroup.needsMe).length;
  }

  int get runningCount {
    final tasks = snapshot?.tasks ?? const <WorkbenchTaskItem>[];
    return tasks.where((t) => resolveEffectiveTaskGroup(t) == WorkbenchTaskGroup.running).length;
  }

  int get completedCount {
    final tasks = snapshot?.tasks ?? const <WorkbenchTaskItem>[];
    return tasks.where(isExplicitlyCompleted).length;
  }

  int get onlineDevicesCount {
    final devices = snapshot?.devices ?? const <WorkbenchDeviceSummary>[];
    return devices.where((d) => d.connected && d.platform != '浏览器').length;
  }

  PartialAlertSummary get partialAlert => buildPartialAlertSummary(
    snapshot,
    gatewayOnline: gatewayOnline,
    gatewayError: gatewayError,
  );

  static String _taskFingerprint(WorkbenchTaskItem task) => [
    task.runId ?? '',
    task.turnId ?? '',
    task.rawState,
    task.stateLabel,
    task.waitReason ?? '',
    '${task.pendingApprovals}',
    '${task.pendingQuestions}',
    task.updatedAt ?? '',
    task.lastActivityAt ?? '',
    task.summary,
    task.latestStep ?? '',
    task.title,
    task.progress?.mode ?? '',
    task.progress?.currentStep ?? '',
    '${task.progress?.completedSteps ?? ''}/${task.progress?.totalSteps ?? ''}',
    '${task.composer?.canSend ?? ''}:${task.composer?.canStop ?? ''}:${task.composer?.expectedRevision ?? ''}:${task.composer?.expectedTurnId ?? ''}',
  ].join('\u001f');

  static const String _appsCacheKey = 'ar_desktop_apps_cache_v1';
  static const int _maxAppsCacheChars = 65536;

  void _persistAppsCache(AppsDiscoveryPayload payload) {
    if (!payload.ok) return;
    try {
      final encoded = jsonEncode(payload.toJson());
      if (encoded.length <= _maxAppsCacheChars) {
        bridge.writeLocalSetting(_appsCacheKey, encoded);
      }
    } catch (_) {}
  }

  void _loadLocalPrefs() {
    try {
      final modeStr = bridge.readLocalSetting('ar_desktop_theme_mode');
      if (modeStr == 'dark') themeMode = ThemeMode.dark;
      if (modeStr == 'light') themeMode = ThemeMode.light;
      final accentId = bridge.readLocalSetting('ar_desktop_accent');
      if (accentId.isNotEmpty) accent = AppAccent.preset(accentId);
      final folded = bridge.readLocalSetting('ar_desktop_sidebar_folded') == '1';
      final width = double.tryParse(bridge.readLocalSetting('ar_desktop_sidebar_width'));
      layout = DesktopLayout(
        sidebarWidth: (width ?? DesktopLayout.defaultWidth).clamp(DesktopLayout.minWidth, DesktopLayout.maxWidth),
        folded: folded,
        loaded: true,
      );
      final cachedAppsRaw = bridge.readLocalSetting(_appsCacheKey);
      if (cachedAppsRaw.isNotEmpty && cachedAppsRaw.length <= _maxAppsCacheChars) {
        try {
          final decoded = jsonDecode(cachedAppsRaw);
          if (decoded is Map) {
            final map = decoded.map((k, v) => MapEntry(k.toString(), v));
            if (map['ok'] == true) {
              final parsed = AppsDiscoveryPayload.fromJson(map);
              if (parsed.ok) {
                _rawDiscovery = parsed;
                _recomputeEffectiveDiscovery();
              }
            }
          }
        } catch (_) {}
      }
    } catch (_) {
      layout = const DesktopLayout(loaded: true);
    }
  }

  void start() {
    if (_started || _disposed) return;
    _started = true;
    _documentVisible = !bridge.isDocumentHidden;
    _unsubscribe = bridge.subscribe(_onPushEvent);
    bridge.setStreamActive(isVisible);
    unawaited(_bootstrap());
  }

  Future<void> _bootstrap() async {
    _syncWindowTheme();
    try {
      final info = await bridge.getHostInfo();
      if (_disposed) return;
      hostInfo = info;
      if (info.relayCheckOnly) {
        bridge.setStreamActive(false);
        notifyListeners();
        return;
      }
      if (info.openDevices || (info.defaultDevices && section == DesktopSection.gateway)) {
        setSection(DesktopSection.devices);
      }
      if (info.gatewayError != null && info.gatewayError!.isNotEmpty) {
        gatewayError = info.gatewayError;
      }
      notifyListeners();
    } catch (_) {}
    _hostReady = true;
    if (!hostInfo.relayCheckOnly) {
      unawaited(scanApps(force: false));
    }
    await refreshSnapshot(fresh: false);
  }

  void _onPushEvent(HostPushEvent event) {
    if (_disposed) return;
    if (hostInfo.relayCheckOnly) return;
    switch (event.event) {
      case 'open_gateway':
        setSection(DesktopSection.gateway);
        triggerSnapshotRefresh(immediate:true);
      case 'open_devices':
        setSection(DesktopSection.devices);
        triggerSnapshotRefresh(fresh:false,immediate:true);
      case 'visibility_changed':
        final visible = event.data['visible'] != false;
        setHostVisible(visible);
      case 'gateway_changed':
        triggerSnapshotRefresh(fresh: false, immediate: false);
      case 'host_status':
        hostInfo = HostInfoPayload.fromJson(
          {
            'mode': hostInfo.mode,
            'hostVersion': hostInfo.hostVersion,
            'gatewayPort': hostInfo.gatewayPort,
            'gatewayOwned': hostInfo.gatewayOwned,
            'supportsRelayCheck': hostInfo.supportsRelayCheck,
            'gatewayRunning': hostInfo.gatewayRunning,
            'gatewayOnline': hostInfo.gatewayOnline,
            'gatewayError': hostInfo.gatewayError,
            'managerUrl': hostInfo.managerUrl,
            'phonePreviewUrl': hostInfo.phonePreviewUrl,
            'supportsNativeDialogs': hostInfo.supportsNativeDialogs,
            'supportsAppLaunch': hostInfo.supportsAppLaunch,
            'platform': hostInfo.platform,
            'previewMode': hostInfo.previewMode,
            'uiEngine': hostInfo.uiEngine,
            ...event.data,
          },
          fallbackMode: hostInfo.mode,
        );
        if (event.data.containsKey('gatewayOnline')) {
          gatewayOnline = event.data['gatewayOnline'] == true;
        }
        if (event.data.containsKey('gatewayError')) {
          gatewayError = event.data['gatewayError']?.toString();
        }
        notifyListeners();
        if (gatewayOnline) {
          triggerSnapshotRefresh(fresh: false, immediate: false);
        }
    }
  }

  void setHostVisible(bool visible) {
    if (_disposed || _hostVisible == visible) return;
    final wasVisible = isVisible;
    _hostVisible = visible;
    _syncVisibility(wasVisible);
  }

  void setDocumentVisible(bool visible) {
    if (_disposed || _documentVisible == visible) return;
    final wasVisible = isVisible;
    _documentVisible = visible;
    _syncVisibility(wasVisible);
  }

  void _syncVisibility(bool wasVisible) {
    bridge.setStreamActive(isVisible);
    if (wasVisible != isVisible) notifyListeners();
    if (!isVisible) {
      _pollTimer?.cancel();
      _pollTimer = null;
      _debounceTimer?.cancel();
      _debounceTimer = null;
      return;
    }
    if (!wasVisible && isVisible) {
      triggerSnapshotRefresh(fresh: false, immediate: true);
    }
  }

  void triggerSnapshotRefresh({bool fresh = false, bool immediate = false}) {
    if (_disposed) return;
    if (!fresh && !isVisible) return;
    if (!_hostReady && _started) return;
    if (_snapshotInFlight) {
      _pendingRefresh = true;
      if (fresh) _pendingFresh = true;
      return;
    }
    if (immediate) {
      _debounceTimer?.cancel();
      _debounceTimer = null;
      unawaited(refreshSnapshot(fresh: fresh));
      return;
    }
    _pendingFresh = _pendingFresh || fresh;
    _debounceTimer ??= Timer(const Duration(milliseconds: 160), () {
      _debounceTimer = null;
      final useFresh = _pendingFresh;
      _pendingFresh = false;
      if (!_disposed && (useFresh || isVisible)) {
        unawaited(refreshSnapshot(fresh: useFresh));
      }
    });
  }

  Future<void> refreshSnapshot({bool fresh = false}) async {
    if (_disposed) return;
    if (_snapshotInFlight) {
      _pendingRefresh = true;
      if (fresh) _pendingFresh = true;
      return;
    }
    _pollTimer?.cancel();
    _pollTimer = null;
    _snapshotInFlight = true;
    if (snapshot == null) {
      loadingSnapshot = true;
    } else {
      refreshingSnapshot = true;
    }
    notifyListeners();

    WorkbenchTaskItem? detailToRefresh;
    bool triggerEdgeRescan = false;
    final generation=_viewGeneration;

    try {
      final compact = managing && bridge is NetworkBridge && bridge.mode=='webview2';
      final snap = compact ? await _readStatus() : await bridge.getSnapshot(fresh: fresh);
      if (_disposed || generation != _viewGeneration) return;
      if (compact) { _statusCache=snap; } else { _taskCache=snap; }
      final prevOnline = _lastKnownGatewayOnline;
      snapshot = snap;
      gatewayOnline = snap.gateway.online;
      gatewayError = snap.gateway.error ?? snap.error;
      _lastKnownGatewayOnline = gatewayOnline;
      if (snap.ok && gatewayOnline) {
        lastSuccessAt = DateTime.now();
      }
      _recomputeEffectiveDiscovery();
      // Only trigger a single host apps.scan on a genuine offline -> online edge (NEVER on 5s polls!).
      if (prevOnline == false && gatewayOnline == true && _appsScannedOnce) {
        triggerEdgeRescan = true;
      }
      if(!compact) detailToRefresh = _reconcileSelectedTaskAfterSnapshot(snap, fresh: fresh);
    } catch (err) {
      if (_disposed || generation != _viewGeneration) return;
      gatewayOnline = false;
      gatewayError = err.toString();
      _lastKnownGatewayOnline = false;
      _recomputeEffectiveDiscovery();
      if (selectedIdentityKey != null && _lastSelectedTask != null) {
        selectedTaskUnverified = true;
        selectedTaskUnverifiedReason = '本机网关当前离线，该对话实时状态待核实，暂保留上次已读取内容。';
      }
    } finally {
      _snapshotInFlight = false;
      loadingSnapshot = false;
      refreshingSnapshot = false;
      if (!_disposed) {
        notifyListeners();
        if (detailToRefresh != null) {
          _triggerSilentDetailRefresh(detailToRefresh);
        }
        if (triggerEdgeRescan) {
          unawaited(scanApps(force: true));
        }
        if (_pendingRefresh) {
          final nextFresh = _pendingFresh;
          _pendingRefresh = false;
          _pendingFresh = false;
          if (nextFresh || isVisible) {
            triggerSnapshotRefresh(fresh: nextFresh, immediate: false);
          }
        } else {
          _scheduleNextPoll();
        }
      }
    }
  }

  /// Reconciles the active selection against the newly fetched snapshot:
  /// - Present & unchanged (and not fresh): no detail fetch (zero redundant RPCs).
  /// - Present & material fingerprint changed (or fresh) while visible: returns task for silent in-place refresh.
  /// - Absent from a COMPLETE snapshot: clears selection + taskDetail + bumps tracker seq.
  /// - Absent from a PARTIAL/offline/degraded snapshot: preserves visibility honestly with unverified notice.
  WorkbenchTaskItem? _reconcileSelectedTaskAfterSnapshot(WorkbenchSnapshot snap, {required bool fresh}) {
    final key = selectedIdentityKey;
    if (key == null) return null;

    WorkbenchTaskItem? found;
    for (final t in snap.tasks) {
      if (t.identityKey == key) {
        found = t;
        break;
      }
    }

    if (found != null) {
      final nextFp = _taskFingerprint(found);
      final changed = _selectedTaskFingerprint != nextFp;
      _lastSelectedTask = found;
      _selectedTaskFingerprint = nextFp;
      selectedTaskUnverified = false;
      selectedTaskUnverifiedReason = null;

      if (fresh) return found;
      if (changed && isVisible && section == DesktopSection.tasks) return found;
      return null;
    }

    // Selected task is absent from snap.tasks: check whether snapshot is complete for that provider.
    final agent = _lastSelectedTask?.agent;
    WorkbenchProviderSummary? provider;
    if (agent != null) {
      for (final p in snap.providers) {
        if (p.agent == agent) {
          provider = p;
          break;
        }
      }
    }
    final providerUnverified = provider != null &&
        (provider.partial ||
            provider.status == 'offline' ||
            provider.status == 'error' ||
            provider.status == 'degraded' ||
            (provider.error?.isNotEmpty ?? false));
    final isCompleteSnapshot = !snap.partial && snap.gateway.online && !providerUnverified;

    if (isCompleteSnapshot) {
      _clearSelectionFields();
      return null;
    }

    selectedTaskUnverified = true;
    selectedTaskUnverifiedReason = !snap.gateway.online
        ? '本机网关当前离线，该对话实时状态待核实，暂保留上次已读取内容。'
        : providerUnverified
        ? '${provider.label} 当前处于部分同步或离线状态，该对话状态待核实。'
        : '当前快照为部分同步，该对话状态待核实，暂保留上次已读取内容。';
    return null;
  }

  void _clearSelectionFields() {
    _detailTracker.clear();
    selectedIdentityKey = null;
    _lastSelectedTask = null;
    _selectedTaskFingerprint = null;
    selectedTaskUnverified = false;
    selectedTaskUnverifiedReason = null;
    taskDetail = null;
    loadingDetail = false;
    detailError = null;
    _queuedSilentDetailTask = null;
  }

  void _scheduleNextPoll() {
    _pollTimer?.cancel();
    if (_disposed || !isVisible) return;
    _pollTimer = Timer(pollInterval, () {
      _pollTimer = null;
      if (!_disposed && isVisible) {
        unawaited(refreshSnapshot(fresh: false));
      }
    });
  }

  // --- Navigation & Layout ---

  void setSection(DesktopSection next) {
    if (section == next) return;
    final switched = (next==DesktopSection.tasks) == managing && bridge is NetworkBridge;
    section = next;
    if (switched && bridge.mode=='webview2') {
      _viewGeneration++;
      if (!managing) {
        snapshot = _taskCache;
        if (selectedIdentityKey != null) {
          selectedTaskUnverified=true;
          selectedTaskUnverifiedReason='正在核实任务状态…';
        }
      } else {
        snapshot = _statusCache;
      }
      _recomputeEffectiveDiscovery();
      triggerSnapshotRefresh(immediate:true);
    }
    notifyListeners();
    if (next == DesktopSection.apps && (!_appsScannedOnce || discovery == null)) {
      unawaited(scanApps(force: false));
    } else if (next == DesktopSection.monitor && logs == null) {
      unawaited(refreshLogs());
    }
  }

  void toggleSidebarFold() => setSidebarFolded(!layout.folded);

  void setSidebarFolded(bool folded) {
    if (layout.folded == folded) return;
    layout = layout.copyWith(folded: folded);
    bridge.writeLocalSetting('ar_desktop_sidebar_folded', folded ? '1' : '0');
    notifyListeners();
  }

  void resizeSidebar(double width) {
    final clamped = width.clamp(DesktopLayout.minWidth, DesktopLayout.maxWidth);
    if ((layout.sidebarWidth - clamped).abs() < 0.5) return;
    layout = layout.copyWith(sidebarWidth: clamped);
    notifyListeners();
  }

  void persistSidebarWidth() {
    bridge.writeLocalSetting('ar_desktop_sidebar_width', layout.sidebarWidth.toStringAsFixed(0));
  }

  void toggleInspector() {
    inspectorOpen = !inspectorOpen;
    notifyListeners();
  }

  void setInspectorOpen(bool open) {
    if (inspectorOpen == open) return;
    inspectorOpen = open;
    notifyListeners();
  }

  void setInspectorTab(int index) {
    final clamped = index.clamp(0, 2);
    if (inspectorTabIndex == clamped) return;
    inspectorTabIndex = clamped;
    notifyListeners();
  }

  void focusTrajectoryTab({VoidCallback? onOpenNarrow}) {
    inspectorTabIndex = 0;
    inspectorOpen = true;
    notifyListeners();
    onOpenNarrow?.call();
  }

  // --- Per-thread Composer Drafts, Idempotent Send & Turn-Bound Stop ---

  String draftFor(String identityKey) => _draftsByIdentityKey[identityKey] ?? '';

  int draftVersionFor(String identityKey) => _draftVersionByKey[identityKey] ?? 0;

  bool isSending(String identityKey) => _sendingKeys.contains(identityKey);

  bool isStopping(String identityKey) => _stoppingKeys.contains(identityKey);

  String? composerErrorFor(String identityKey) => _composerErrorsByKey[identityKey];

  String? composerNoticeFor(String identityKey) => _composerNoticesByKey[identityKey];

  void setDraft(String identityKey, String text) {
    final prev = _draftsByIdentityKey[identityKey] ?? '';
    if (prev == text) return;
    if (text.isEmpty) {
      _draftsByIdentityKey.remove(identityKey);
    } else {
      _draftsByIdentityKey[identityKey] = text;
    }
    // Editing the draft invalidates any previous pending send opId for different content.
    final pending = _pendingSendOps[identityKey];
    if (pending != null && !pending.fingerprint.endsWith('\u001f$text')) {
      _pendingSendOps.remove(identityKey);
    }
    var shouldNotify = false;
    if (_composerErrorsByKey.remove(identityKey) != null) shouldNotify = true;
    if (_composerNoticesByKey.remove(identityKey) != null) shouldNotify = true;
    if (prev.trim().isEmpty != text.trim().isEmpty) shouldNotify = true;
    if (shouldNotify) notifyListeners();
  }

  void clearDraft(String identityKey) {
    final hadImages = _draftImages.remove(identityKey) != null;
    final hadText = (_draftsByIdentityKey.remove(identityKey) ?? '').isNotEmpty;
    _pendingSendOps.remove(identityKey);
    final hadErr = _composerErrorsByKey.remove(identityKey) != null;
    final hadNotice = _composerNoticesByKey.remove(identityKey) != null;
    _draftVersionByKey[identityKey] = (_draftVersionByKey[identityKey] ?? 0) + 1;
    if (hadText || hadImages || hadErr || hadNotice) {
      notifyListeners();
    }
  }

  void dismissComposerFeedback(String identityKey) {
    final a = _composerErrorsByKey.remove(identityKey) != null;
    final b = _composerNoticesByKey.remove(identityKey) != null;
    if (a || b) notifyListeners();
  }

  static bool _matchesReceiptTarget(
    WorkbenchActionReceipt? receipt, {
    required String expectedOpId,
    required WorkbenchAgent agent,
    required String id,
    required String? scope,
  }) {
    if (receipt == null) return false;
    if (receipt.opId != expectedOpId) return false;
    if (receipt.agent != agent) return false;
    if (receipt.id != id) return false;
    if (scope != null && scope.isNotEmpty && receipt.scope != scope) return false;
    return true;
  }

  Future<WorkbenchCommandResponse> sendCurrentDraft(WorkbenchTaskItem task) async {
    final key = task.identityKey;
    if (_disposed) {
      return const WorkbenchCommandResponse(ok: false, code: 'disposed', error: '工作台已关闭');
    }
    if (_sendingKeys.contains(key) || _stoppingKeys.contains(key)) {
      return const WorkbenchCommandResponse(ok: false, code: 'in_flight', error: '当前会话已有操作执行中，请勿重复提交。');
    }

    final detail = taskDetail?.identityKey == key ? taskDetail : null;
    final cap = resolveEffectiveComposerCapability(
      task,
      detail,
      gatewayOnline: gatewayOnline,
      unverified: selectedTaskUnverified && selectedIdentityKey == key,
    );

    final rawText = _draftsByIdentityKey[key] ?? '';
    final images = imagesFor(key);
    final sanitizedText = rawText.replaceAll('\u0000', '');
    if (images.isNotEmpty) {
      final msg = task.agent == WorkbenchAgent.claude && (cap.desktopBinding == null || sanitizedText.trim().isEmpty)
          ? 'Claude 需要桌面直连并附上一句话，图片已保留。'
          : task.agent == WorkbenchAgent.antigravity && cap.sendMode == 'steer'
          ? 'Anti 插话不能带图，请等任务空闲再发。' : null;
      if (msg != null) {
        _composerErrorsByKey[key]=msg;
        notifyListeners();
        return WorkbenchCommandResponse(ok:false,code:'images_unavailable',error:msg);
      }
    }
    if (sanitizedText.trim().isEmpty && images.isEmpty) {
      return const WorkbenchCommandResponse(ok: false, code: 'empty_text', error: '请输入要发送的内容。');
    }
    if (!cap.canSend) {
      final msg = cap.sendDisabledReason ?? '当前会话状态不支持直接发送。';
      _composerErrorsByKey[key] = msg;
      _composerNoticesByKey.remove(key);
      notifyListeners();
      return WorkbenchCommandResponse(ok: false, code: 'unsupported', error: msg);
    }

    final effectiveScope = cap.runtimeKey ?? detail?.scope ?? task.scope;
    final effectiveMode = cap.sendMode;
    final expectedTurnId = cap.expectedTurnId ?? task.turnId;
    final expectedRevision = cap.expectedRevision;
    final fingerprint = [
      'send',
      task.agent.wire,
      effectiveScope ?? '',
      task.id,
      effectiveMode ?? '',
      expectedTurnId ?? '',
      expectedRevision ?? '',
      cap.cliTurn ?? '',
      cap.desktopBinding ?? '',
      cap.desktopTurn ?? '',
      for (final image in images) image['data']!,
      sanitizedText,
    ].join('\u001f');

    // Reuse pending opId ONLY if retrying the exact same payload after pending/unknown outcome.
    final prevPending = _pendingSendOps[key];
    final opId = (prevPending != null && prevPending.fingerprint == fingerprint)
        ? prevPending.opId
        : generateUuidV4();
    _pendingSendOps[key] = (opId: opId, fingerprint: fingerprint);

    _sendingKeys.add(key);
    _composerErrorsByKey.remove(key);
    _composerNoticesByKey.remove(key);
    notifyListeners();

    try {
      final res = await bridge.sendMessage(
        agent: task.agent,
        id: task.id,
        opId: opId,
        text: sanitizedText,
        images: images,
        scope: effectiveScope,
        mode: effectiveMode,
        expectedTurnId: expectedTurnId,
        expectedRevision: expectedRevision,
        cliTurn: cap.cliTurn,
        desktopBinding: cap.desktopBinding,
        desktopTurn: cap.desktopTurn,
      );
      if (_disposed) return res;

      if (res.ok &&
          !_matchesReceiptTarget(
            res.receipt,
            expectedOpId: opId,
            agent: task.agent,
            id: task.id,
            scope: effectiveScope,
          )) {
        _composerNoticesByKey.remove(key);
        _composerErrorsByKey[key] = '回执目标与当前会话不一致，未清空草稿，不会自动重发，请刷新原会话核对。';
        return WorkbenchCommandResponse(
          ok: false,
          uncertain: true,
          code: 'receipt_target_mismatch',
          error: _composerErrorsByKey[key],
          receipt: res.receipt,
        );
      }

      if (res.isConfirmedAccepted) {
        // Clear ONLY this thread's draft on confirmed accepted/applied/queued receipt!
        if (identical(_draftImages[key],images)) _draftImages.remove(key);
        if ((_draftsByIdentityKey[key] ?? '') == rawText) {
          _draftsByIdentityKey.remove(key);
          _draftVersionByKey[key] = (_draftVersionByKey[key] ?? 0) + 1;
        }
        _pendingSendOps.remove(key);
        _composerErrorsByKey.remove(key);
        _composerNoticesByKey[key] = res.receiptStatus == 'queued'
            ? '消息已加入排队，等待当前步骤完成。'
            : '消息已发送。';
        unawaited(refreshSnapshot(fresh: true));
        if (selectedIdentityKey == key) {
          unawaited(refreshSelectedTaskDetail());
        }
      } else if (res.isPendingConfirmation) {
        // Keep opId locked against duplicate retry & NEVER auto-resend on timeout!
        _composerErrorsByKey.remove(key);
        _composerNoticesByKey[key] = '已提交，等待本机确认（不会自动重发）';
        unawaited(refreshSnapshot(fresh: false));
      } else if (res.isUnknownOutcome) {
        // NEVER clear draft and NEVER auto-resend! Keep pending opId for safe manual retry if desired.
        _composerNoticesByKey.remove(key);
        _composerErrorsByKey[key] = (res.error != null && res.error!.trim().isNotEmpty)
            ? res.error!.trim()
            : '未收到执行确认，请刷新原会话核对，消息不会自动重发（草稿已保留）';
      } else {
        // Explicit business rejection / failure -> KEEP draft intact, clear stale opId, show exact Chinese error!
        _pendingSendOps.remove(key);
        _composerNoticesByKey.remove(key);
        _composerErrorsByKey[key] = (res.error != null && res.error!.trim().isNotEmpty)
            ? res.error!.trim()
            : '发送失败，草稿已保留。';
        if (res.code == 'state_changed' ||
            res.code == 'configuration_changed' ||
            res.code == 'stale_turn') {
          unawaited(refreshSnapshot(fresh: true));
        }
      }
      return res;
    } catch (err) {
      if (_disposed) {
        return WorkbenchCommandResponse(ok: false, uncertain: true, error: err.toString());
      }
      // Transport exception -> uncertain outcome: KEEP draft & pending opId, NEVER auto-resend!
      _composerNoticesByKey.remove(key);
      _composerErrorsByKey[key] = '未收到执行确认（${err.toString()}），请刷新原会话核对，不会自动重发（草稿已保留）';
      return WorkbenchCommandResponse(
        ok: false,
        uncertain: true,
        code: 'operation_unknown',
        error: _composerErrorsByKey[key],
      );
    } finally {
      _sendingKeys.remove(key);
      if (!_disposed) notifyListeners();
    }
  }

  Future<WorkbenchCommandResponse> stopCurrentTask(WorkbenchTaskItem task) async {
    final key = task.identityKey;
    if (_disposed) {
      return const WorkbenchCommandResponse(ok: false, code: 'disposed', error: '工作台已关闭');
    }
    if (_stoppingKeys.contains(key) || _sendingKeys.contains(key)) {
      return const WorkbenchCommandResponse(ok: false, code: 'in_flight', error: '当前会话已有操作执行中，请稍候。');
    }

    final detail = taskDetail?.identityKey == key ? taskDetail : null;
    final cap = resolveEffectiveComposerCapability(
      task,
      detail,
      gatewayOnline: gatewayOnline,
      unverified: selectedTaskUnverified && selectedIdentityKey == key,
    );

    if (!cap.canStopSafely) {
      final msg = cap.stopDisabledReason ??
          (!cap.hasVerifiableTurnBinding
              ? '缺少可校验的当前轮次标识，无法安全停止。'
              : '当前任务不可停止。');
      _composerErrorsByKey[key] = msg;
      _composerNoticesByKey.remove(key);
      notifyListeners();
      return WorkbenchCommandResponse(
        ok: false,
        code: cap.hasVerifiableTurnBinding ? 'unsupported' : 'missing_turn_binding',
        error: msg,
      );
    }

    final effectiveScope = cap.runtimeKey ?? detail?.scope ?? task.scope;
    final expectedTurnId = cap.expectedTurnId;
    final expectedRevision = cap.expectedRevision;
    final fingerprint = [
      'stop',
      task.agent.wire,
      effectiveScope ?? '',
      task.id,
      expectedTurnId ?? '',
      expectedRevision ?? '',
      cap.cliTurn ?? '',
      cap.desktopBinding ?? '',
      cap.desktopTurn ?? '',
    ].join('\u001f');

    final prevPending = _pendingStopOps[key];
    final opId = (prevPending != null && prevPending.fingerprint == fingerprint)
        ? prevPending.opId
        : generateUuidV4();
    _pendingStopOps[key] = (opId: opId, fingerprint: fingerprint);

    _stoppingKeys.add(key);
    _composerErrorsByKey.remove(key);
    _composerNoticesByKey.remove(key);
    notifyListeners();

    try {
      final res = await bridge.stopTask(
        agent: task.agent,
        id: task.id,
        opId: opId,
        scope: effectiveScope,
        expectedTurnId: expectedTurnId,
        expectedRevision: expectedRevision,
        cliTurn: cap.cliTurn,
        desktopBinding: cap.desktopBinding,
        desktopTurn: cap.desktopTurn,
      );
      if (_disposed) return res;

      if (res.ok &&
          !_matchesReceiptTarget(
            res.receipt,
            expectedOpId: opId,
            agent: task.agent,
            id: task.id,
            scope: effectiveScope,
          )) {
        _composerNoticesByKey.remove(key);
        _composerErrorsByKey[key] = '停止回执目标与当前会话不一致，请刷新原会话核对（不会自动重试）。';
        return WorkbenchCommandResponse(
          ok: false,
          uncertain: true,
          code: 'receipt_target_mismatch',
          error: _composerErrorsByKey[key],
          receipt: res.receipt,
        );
      }

      if (res.isConfirmedAccepted) {
        _pendingStopOps.remove(key);
        _composerErrorsByKey.remove(key);
        _composerNoticesByKey[key] = '已请求停止当前轮次。';
        unawaited(refreshSnapshot(fresh: true));
        if (selectedIdentityKey == key) {
          unawaited(refreshSelectedTaskDetail());
        }
      } else if (res.isPendingConfirmation) {
        _composerErrorsByKey.remove(key);
        _composerNoticesByKey[key] = '已提交停止请求，等待本机确认（不会自动重发）';
        unawaited(refreshSnapshot(fresh: false));
      } else if (res.isUnknownOutcome) {
        _composerNoticesByKey.remove(key);
        _composerErrorsByKey[key] = (res.error != null && res.error!.trim().isNotEmpty)
            ? res.error!.trim()
            : '未收到停止确认，请刷新原会话核对（不会自动重试）。';
      } else {
        _pendingStopOps.remove(key);
        _composerNoticesByKey.remove(key);
        _composerErrorsByKey[key] = (res.error != null && res.error!.trim().isNotEmpty)
            ? res.error!.trim()
            : '停止任务失败。';
        if (res.code == 'state_changed' ||
            res.code == 'configuration_changed' ||
            res.code == 'stale_turn') {
          unawaited(refreshSnapshot(fresh: true));
        }
      }
      return res;
    } catch (err) {
      if (_disposed) {
        return WorkbenchCommandResponse(ok: false, uncertain: true, error: err.toString());
      }
      _composerNoticesByKey.remove(key);
      _composerErrorsByKey[key] = '未收到停止确认（${err.toString()}），请刷新原会话核对。';
      return WorkbenchCommandResponse(
        ok: false,
        uncertain: true,
        code: 'operation_unknown',
        error: _composerErrorsByKey[key],
      );
    } finally {
      _stoppingKeys.remove(key);
      if (!_disposed) notifyListeners();
    }
  }

  void toggleThemeMode() {
    setThemeMode(themeMode == ThemeMode.dark ? ThemeMode.light : ThemeMode.dark);
  }

  void _syncWindowTheme() {
    final native=bridge;
    if(native is DesktopGatewayBridge){
      unawaited((native as DesktopGatewayBridge).setWindowDark(themeMode == ThemeMode.dark));
    }
  }

  void setThemeMode(ThemeMode mode) {
    if (themeMode == mode) return;
    themeMode = mode;
    _syncWindowTheme();
    bridge.writeLocalSetting('ar_desktop_theme_mode', mode == ThemeMode.dark ? 'dark' : 'light');
    notifyListeners();
  }

  void setAccent(AppAccent next) {
    if (accent == next) return;
    accent = next;
    bridge.writeLocalSetting('ar_desktop_accent', next.id);
    notifyListeners();
  }

  // --- Filters & Task Selection (D03 Race-Free) ---

  void setStatusFilter(TaskListFilter next) {
    if (statusFilter == next) return;
    statusFilter = next;
    if (managing) setSection(DesktopSection.tasks);
    notifyListeners();
  }

  void setAgentFilter(WorkbenchAgent? next) {
    final toggled = agentFilter == next ? null : next;
    agentFilter = toggled;
    if (managing) setSection(DesktopSection.tasks);
    notifyListeners();
  }

  void selectAgentFilterExplicit(WorkbenchAgent? next) {
    if (agentFilter == next) return;
    agentFilter = next;
    if (managing) setSection(DesktopSection.tasks);
    notifyListeners();
  }

  void setSearchQuery(String query) {
    if (searchQuery == query) return;
    searchQuery = query;
    if (query.isNotEmpty && section != DesktopSection.tasks) {
      setSection(DesktopSection.tasks);
    }
    notifyListeners();
  }

  void clearSelection() {
    _clearSelectionFields();
    notifyListeners();
  }

  Future<void> selectTask(WorkbenchTaskItem task) async {
    setSection(DesktopSection.tasks);
    selectedIdentityKey = task.identityKey;
    _lastSelectedTask = task;
    _selectedTaskFingerprint = _taskFingerprint(task);
    selectedTaskUnverified = false;
    selectedTaskUnverifiedReason = null;
    taskDetail = null;
    detailError = null;
    loadingDetail = true;
    _queuedSilentDetailTask = null;
    notifyListeners();
    await _fetchTaskDetail(task, silent: false);
  }

  Future<void> refreshSelectedTaskDetail() async {
    final current = selectedTask;
    if (current == null) return;
    final silent = taskDetail != null;
    if (!silent) {
      loadingDetail = true;
      detailError = null;
      notifyListeners();
    }
    await _fetchTaskDetail(current, silent: silent);
  }

  void _triggerSilentDetailRefresh(WorkbenchTaskItem task) {
    if (_disposed || selectedIdentityKey != task.identityKey) return;
    if (_detailRefreshInFlight && _detailTracker.activeKey == task.identityKey) {
      _queuedSilentDetailTask = task;
      return;
    }
    unawaited(_fetchTaskDetail(task, silent: true));
  }

  Future<void> _fetchTaskDetail(WorkbenchTaskItem task, {required bool silent}) async {
    final seq = _detailTracker.begin(task.identityKey);
    _detailRefreshInFlight = true;
    try {
      final detail = await bridge.getTaskDetail(
        agent: task.agent,
        id: task.id,
        scope: task.scope,
      );
      if (_disposed || !_detailTracker.isCurrent(seq, task.identityKey)) return;
      taskDetail = detail;
      detailError = detail.ok ? null : (detail.error ?? '读取任务详情失败');
      loadingDetail = false;
      notifyListeners();
    } catch (err) {
      if (_disposed || !_detailTracker.isCurrent(seq, task.identityKey)) return;
      if (!silent || taskDetail == null) {
        detailError = err.toString();
      }
      loadingDetail = false;
      notifyListeners();
    } finally {
      if (_detailTracker.isCurrent(seq, task.identityKey)) {
        _detailRefreshInFlight = false;
      }
      final queued = _queuedSilentDetailTask;
      if (!_disposed && queued != null && queued.identityKey == selectedIdentityKey && _detailTracker.isCurrent(seq, task.identityKey)) {
        _queuedSilentDetailTask = null;
        unawaited(_fetchTaskDetail(queued, silent: true));
      }
    }
  }

  /// Overlays live snapshot provider status onto OS-scanned Apps & Paths records
  /// without re-scanning the OS every 5s and while strictly preserving manual-path attribution.
  void _recomputeEffectiveDiscovery() {
    final raw = _rawDiscovery;
    if (raw == null) {
      discovery = null;
      return;
    }
    final snap = snapshot;
    if (snap == null && gatewayOnline) {
      discovery = raw;
      return;
    }

    WorkbenchProviderSummary? findProvider(WorkbenchAgent agent) {
      if (snap == null) return null;
      for (final p in snap.providers) {
        if (p.agent == agent) return p;
      }
      return null;
    }

    AppBindingRecord overlay(AppBindingRecord rec, WorkbenchAgent agent) {
      // Preserve manual-path process attribution (#279/#284):
      // NEVER falsely flip bridgeConnected/sessionsReadable to true for an invalid or unrunning custom manual path,
      // and NEVER overwrite multiInstanceNote or bindingInvalidReason!
      final isInvalidManual = rec.mode == 'manual' && (rec.bindingStatus == 'invalid' || !rec.pathVerified);
      final isUnrunningCustomManual =
          rec.mode == 'manual' && !rec.processRunning && (rec.multiInstanceNote?.isNotEmpty ?? false);
      if (isInvalidManual || isUnrunningCustomManual) {
        final hadStaleTrue = rec.bridgeConnected || rec.sessionsReadable;
        return rec.copyWith(
          bridgeConnected: false,
          sessionsReadable: false,
          clearBridgeNote: hadStaleTrue,
        );
      }

      if (!gatewayOnline) {
        final changedFromOnline = rec.bridgeConnected || rec.sessionsReadable;
        return rec.copyWith(
          bridgeConnected: false,
          sessionsReadable: false,
          bridgeNote: changedFromOnline ? '本机网关当前离线，实时桥接状态待核实。' : rec.bridgeNote,
          clearBridgeNote: !changedFromOnline && rec.bridgeNote == null,
        );
      }

      final provider = findProvider(agent);
      if (provider == null) return rec;

      final st = provider.status.toLowerCase();
      final offlineOrErr =
          st == 'offline' || st == 'error' || st == 'unconfigured' || (provider.error?.isNotEmpty ?? false);
      final liveBridge = !offlineOrErr && (st == 'online' || st == 'ready' || st == 'degraded');
      final statusOnlyHealthy =
          isStatusOnlyProviderProbe(provider) && !offlineOrErr && (st == 'ready' || st == 'online');

      WorkbenchProviderSummary? cachedTaskProvider;
      if (statusOnlyHealthy && _taskCache != null && _taskCache!.gateway.online) {
        for (final tp in _taskCache!.providers) {
          if (tp.agent == agent) {
            cachedTaskProvider = tp;
            break;
          }
        }
      }
      final cachedTaskExplicitFailure =
          cachedTaskProvider != null &&
          !isStatusOnlyProviderProbe(cachedTaskProvider) &&
          ((cachedTaskProvider.error?.isNotEmpty ?? false) ||
              cachedTaskProvider.status.toLowerCase() == 'error' ||
              ((cachedTaskProvider.partial || cachedTaskProvider.status.toLowerCase() == 'degraded') &&
                  cachedTaskProvider.totalLoaded == 0));

      final liveSessions = statusOnlyHealthy
          ? !cachedTaskExplicitFailure
          : (liveBridge && (!provider.partial || provider.totalLoaded > 0));

      // Structurally reconcile bridgeNote whenever live snapshot provider state supersedes the raw scan
      // (zero brittle substring filtering — derived strictly from live WorkbenchProviderSummary!).
      final stateSuperseded = liveBridge != rec.bridgeConnected || liveSessions != rec.sessionsReadable;
      if (!stateSuperseded) {
        return rec;
      }

      if (liveBridge && liveSessions) {
        if (!statusOnlyHealthy && provider.partial && (provider.partialReason?.isNotEmpty ?? false)) {
          return rec.copyWith(
            bridgeConnected: true,
            sessionsReadable: true,
            bridgeNote: '${provider.label} 当前部分同步：${provider.partialReason}',
          );
        }
        return rec.copyWith(
          bridgeConnected: true,
          sessionsReadable: true,
          clearBridgeNote: true,
        );
      }

      if (liveBridge && !liveSessions) {
        final rawReason = statusOnlyHealthy
            ? (cachedTaskProvider?.error?.isNotEmpty == true
                  ? cachedTaskProvider!.error
                  : cachedTaskProvider?.partialReason)
            : provider.partialReason;
        final reason = (rawReason?.isNotEmpty ?? false) ? '（$rawReason）' : '';
        return rec.copyWith(
          bridgeConnected: true,
          sessionsReadable: false,
          bridgeNote: '${provider.label} 桥接已连通，但会话列表暂待核实$reason。',
        );
      }

      final liveReason = (provider.error?.isNotEmpty ?? false)
          ? provider.error!
          : (provider.partialReason?.isNotEmpty ?? false)
          ? provider.partialReason!
          : '${provider.label} 当前未连通（${provider.statusLabel}）。';
      return rec.copyWith(
        bridgeConnected: false,
        sessionsReadable: false,
        bridgeNote: liveReason,
      );
    }

    discovery = raw.copyWith(
      codex: overlay(raw.codex, WorkbenchAgent.codex),
      antigravity: overlay(raw.antigravity, WorkbenchAgent.antigravity),
      claude: overlay(raw.claude, WorkbenchAgent.claude),
      claudeDesktop: raw.claudeDesktop != null ? overlay(raw.claudeDesktop!, WorkbenchAgent.claude) : null,
    );
  }

  // --- Apps & Paths (offline-capable) ---

  Future<void> scanApps({bool force = false}) async {
    if (_disposed || scanningApps) return;
    scanningApps = true;
    notifyListeners();
    try {
      final res = await bridge.scanApps(force: force);
      if (_disposed) return;
      _rawDiscovery = res;
      _recomputeEffectiveDiscovery();
      _appsScannedOnce = true;
      if (res.ok) _persistAppsCache(res);
    } catch (err) {
      if (_disposed) return;
      if (_rawDiscovery == null) {
        _rawDiscovery = AppsDiscoveryPayload(
          ok: false,
          codex: AppBindingRecord.empty('codex', 'Codex Desktop'),
          antigravity: AppBindingRecord.empty('antigravity', 'Antigravity'),
          claude: AppBindingRecord.empty('claude', 'Claude'),
          error: err.toString(),
        );
        _recomputeEffectiveDiscovery();
      }
    } finally {
      scanningApps = false;
      if (!_disposed) notifyListeners();
    }
  }

  Future<AppBrowseResponse> browseAppPath(String app, {String? currentPath}) =>
      bridge.browseAppPath(app: app, currentPath: currentPath);

  Future<AppVerifyResponse> verifyAppPath({
    required String app,
    required String path,
    String? kind,
    String? packageFamilyName,
    String? aumid,
    String? runtime,
  }) => bridge.verifyAppPath(
    app: app,
    path: path,
    kind: kind,
    packageFamilyName: packageFamilyName,
    aumid: aumid,
    runtime: runtime,
  );

  Future<AppSaveBindingResponse> saveAppBinding(Map<String, dynamic> request) async {
    final res = await bridge.saveAppBinding(request);
    if (!_disposed && res.discovery != null) {
      _rawDiscovery = res.discovery;
      _recomputeEffectiveDiscovery();
      if (res.discovery!.ok) _persistAppsCache(res.discovery!);
      notifyListeners();
    } else if (!_disposed && res.ok) {
      unawaited(scanApps(force: true));
    }
    return res;
  }

  Future<AppActionResponse> resetAppAuto(String app) async {
    final res = await bridge.resetAppAuto(app: app);
    if (!_disposed && res.discovery != null) {
      _rawDiscovery = res.discovery;
      _recomputeEffectiveDiscovery();
      if (res.discovery!.ok) _persistAppsCache(res.discovery!);
      notifyListeners();
    } else if (!_disposed && res.ok) {
      unawaited(scanApps(force: true));
    }
    return res;
  }

  Future<AppActionResponse> launchApp(
    String app, {
    String? taskId,
    String? workspace,
    String? scope,
  }) => bridge.launchApp(app: app, taskId: taskId, workspace: workspace, scope: scope);

  Future<AppActionResponse> openClaudeDialog() => bridge.openClaudeDialog();

  Future<AppActionResponse> copyText(String text) => bridge.copyText(text);

  Future<AppActionResponse> openExternal(String url) => bridge.openExternal(url);

  // --- Devices & Gateway ---

  Future<void> refreshLogs({int limit = 200}) async {
    if (_disposed || loadingLogs) return;
    loadingLogs = true;
    notifyListeners();
    try {
      final res = await bridge.getLogs(limit: limit);
      if (_disposed) return;
      logs = res;
    } catch (err) {
      if (_disposed) return;
      logs = WorkbenchLogs(ok: false, lines: const [], error: err.toString());
    } finally {
      loadingLogs = false;
      if (!_disposed) notifyListeners();
    }
  }

  Future<void> startGateway() async {
    if (_disposed) return;
    gatewayActionBusy = 'start';
    gatewayActionNotice = null;
    notifyListeners();
    try {
      final res = await bridge.startGateway();
      if (_disposed) return;
      gatewayActionNotice = res.ok ? (res.message ?? '已请求启动网关，正在等待就绪…') : (res.error ?? '启动网关失败');
      if (res.ok) {
        triggerSnapshotRefresh(fresh: true, immediate: false);
      }
    } finally {
      gatewayActionBusy = null;
      if (!_disposed) notifyListeners();
    }
  }

  Future<void> stopGateway() async {
    if (_disposed) return;
    gatewayActionBusy = 'stop';
    gatewayActionNotice = null;
    notifyListeners();
    try {
      final res = await bridge.stopGateway();
      if (_disposed) return;
      gatewayActionNotice = res.ok ? (res.message ?? '已请求停止网关。') : (res.error ?? '停止网关失败');
      if (res.ok) {
        triggerSnapshotRefresh(fresh: true, immediate: false);
      }
    } finally {
      gatewayActionBusy = null;
      if (!_disposed) notifyListeners();
    }
  }

  Future<void> openManager() async {
    final res = await bridge.openManager();
    if (_disposed) return;
    gatewayActionNotice = res.ok ? (res.message ?? '已打开原总控台 (/deskduo)。') : (res.error ?? '无法打开原总控台。');
    notifyListeners();
  }

  Future<void> openPhonePreview() async {
    final res = await bridge.openPhonePreview();
    if (_disposed) return;
    gatewayActionNotice = res.ok ? (res.message ?? '已打开手机网页预览。') : (res.error ?? '无法打开手机网页预览。');
    notifyListeners();
  }

  Future<void> openLogsFolder() async {
    final res = await bridge.openLogsFolder();
    if (_disposed) return;
    gatewayActionNotice = res.ok ? (res.message ?? '已打开日志目录。') : (res.error ?? '无法打开日志目录。');
    notifyListeners();
  }

  @override
  void dispose() {
    _disposed = true;
    _pollTimer?.cancel();
    _debounceTimer?.cancel();
    _unsubscribe?.call();
    _unsubscribe = null;
    bridge.dispose();
    super.dispose();
  }
}
