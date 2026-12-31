import 'dart:async';
import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

import 'package:agentrelay_desktop_ui/bridge/workbench_bridge.dart';
import 'package:agentrelay_desktop_ui/desktop/desktop_layout_state.dart';
import 'package:agentrelay_desktop_ui/main.dart';
import 'package:agentrelay_desktop_ui/models/workbench_models.dart';
import 'package:agentrelay_desktop_ui/state/workbench_controller.dart';
import 'package:agentrelay_desktop_ui/state/workbench_semantics.dart';
import 'package:agentrelay_desktop_ui/theme/theme.dart';
import 'package:agentrelay_desktop_ui/views/brand_mark.dart';

class _NetworkCacheMockBridge implements WorkbenchBridge, NetworkBridge {
  _NetworkCacheMockBridge({
    Map<String, String>? initialSettings,
    this.networkProviders = const [],
    this.taskProviders = const [],
    this.pendingScanCompleter,
    this.discoveryPayload,
  }) : settings = Map<String, String>.from(initialSettings ?? const {});

  final Map<String, String> settings;
  List<Map<String, dynamic>> networkProviders;
  List<Map<String, dynamic>> taskProviders;
  Completer<AppsDiscoveryPayload>? pendingScanCompleter;
  AppsDiscoveryPayload? discoveryPayload;

  int scanCalls = 0;
  final List<bool> scanForceArgs = [];
  int networkReads = 0;
  int snapshotReads = 0;

  static AppsDiscoveryPayload defaultDiscovery({
    String scannedAt = '2026-12-31T06:00:00Z',
    bool codexBridge = false,
    bool codexSessions = false,
    bool agBridge = false,
    bool agSessions = false,
    bool claudeBridge = false,
    bool claudeSessions = false,
  }) => AppsDiscoveryPayload.fromJson({
    'ok': true,
    'scannedAt': scannedAt,
    'apps': {
      'codex': {
        'app': 'codex',
        'label': 'Codex Desktop',
        'mode': 'auto',
        'bindingStatus': 'auto',
        'selectedKind': 'appx',
        'selectedPath': r'C:\Program Files\WindowsApps\OpenAI.Codex\app\ChatGPT.exe',
        'selectedPackageFamilyName': 'OpenAI.Codex_2p2nqsd0c76g0',
        'displayVersion': '26.2.0',
        'discovered': true,
        'pathVerified': true,
        'bindingSaved': false,
        'processRunning': true,
        'bridgeConnected': codexBridge,
        'sessionsReadable': codexSessions,
        'candidates': [
          {
            'id': 'codex-store',
            'app': 'codex',
            'kind': 'appx',
            'productName': 'Codex (Microsoft Store)',
            'version': '26.2.0',
            'source': 'Microsoft Store',
            'path': r'C:\Program Files\WindowsApps\OpenAI.Codex\app\ChatGPT.exe',
            'packageFamilyName': 'OpenAI.Codex_2p2nqsd0c76g0',
            'verified': true,
            'verificationLabel': '已通过 Microsoft Store 包身份验证',
            'running': true,
          },
        ],
      },
      'antigravity': {
        'app': 'antigravity',
        'label': 'Antigravity',
        'mode': 'auto',
        'bindingStatus': 'auto',
        'selectedPath': r'C:\Users\Demo\AppData\Local\Programs\Antigravity\Antigravity.exe',
        'displayVersion': '2.44.0',
        'discovered': true,
        'pathVerified': true,
        'bindingSaved': false,
        'processRunning': true,
        'bridgeConnected': agBridge,
        'sessionsReadable': agSessions,
        'candidates': [],
      },
      'claude': {
        'app': 'claude',
        'label': 'Claude',
        'mode': 'auto',
        'bindingStatus': 'auto',
        'selectedPath': r'C:\Users\Demo\AppData\Local\AnthropicClaude\claude.exe',
        'discovered': true,
        'pathVerified': true,
        'bindingSaved': false,
        'processRunning': false,
        'bridgeConnected': claudeBridge,
        'sessionsReadable': claudeSessions,
        'candidates': [],
      },
    },
    'claudeEnv': {
      'runtime': 'native',
      'enabled': true,
      'nativeExecutable': r'C:\Users\Demo\.local\bin\claude.exe',
      'nativeProjects': [
        {'id': 'p1', 'name': 'Demo', 'cwd': r'E:\Work\Demo'},
      ],
      'wslDistribution': 'Ubuntu-24.04',
      'wslUser': 'dev',
      'wslProjects': const [],
      'wslDistrosAvailable': const ['Ubuntu-24.04'],
      'desktopBindingMode': 'auto',
      'desktopBindingStatus': 'auto',
      'desktopSelectedPath': r'C:\Users\Demo\AppData\Local\AnthropicClaude\claude.exe',
      'desktopCandidates': const [],
      'cliCandidates': const [],
    },
  });

  @override
  String get mode => 'webview2';

  @override
  bool get isDocumentHidden => false;

  @override
  Future<HostInfoPayload> getHostInfo() async => const HostInfoPayload(
    mode: 'webview2',
    hostVersion: '0.8.4',
    gatewayPort: 4545,
    gatewayRunning: true,
    gatewayOnline: true,
    supportsNativeDialogs: true,
    supportsAppLaunch: true,
    uiEngine: 'flutter-dsh',
  );

  @override
  Future<Map<String, dynamic>> network(NetworkAction action, {Map<String, dynamic> payload = const {}}) async {
    networkReads++;
    return {
      'ok': true,
      'gateway': {
        'online': true,
        'version': '0.8.4',
        'hostname': 'WORKSTATION-01',
        'port': 4545,
        'phoneLanReady': true,
        'passwordConfigured': true,
        'lanUrls': ['https://192.168.1.8:4547'],
        'tailscaleUrls': const [],
      },
      'network': {
        'revision': 1,
        'lanEnabled': true,
        'tailscaleEnabled': true,
        'relayEnabled': false,
        'discoveryEnabled': true,
        'preferred': 'auto',
      },
      'devices': const [],
      'providers': networkProviders,
    };
  }

  @override
  Future<WorkbenchSnapshot> getSnapshot({bool fresh = false}) async {
    snapshotReads++;
    return WorkbenchSnapshot.fromJson({
      'ok': true,
      'generatedAt': '2026-12-31T06:01:00Z',
      'gateway': {'online': true, 'version': '0.8.4'},
      'providers': taskProviders,
      'tasks': const [],
      'partial': false,
      'warnings': const [],
      'devices': const [],
    });
  }

  @override
  Future<AppsDiscoveryPayload> scanApps({bool force = false}) async {
    scanCalls++;
    scanForceArgs.add(force);
    final pending = pendingScanCompleter;
    if (pending != null && !pending.isCompleted) {
      return pending.future;
    }
    return discoveryPayload ?? defaultDiscovery();
  }

  @override
  String readLocalSetting(String key) => settings[key] ?? '';

  @override
  void writeLocalSetting(String key, String value) {
    settings[key] = value;
  }

  @override
  void Function() subscribe(void Function(HostPushEvent event) listener) => () {};

  @override
  void setStreamActive(bool active) {}

  @override
  void dismissBootShell() {}

  @override
  void dispose() {}

  @override
  Future<WorkbenchTaskDetail> getTaskDetail({
    required WorkbenchAgent agent,
    required String id,
    String? scope,
  }) => throw UnimplementedError();

  @override
  Future<WorkbenchCommandResponse> sendMessage({
    required WorkbenchAgent agent,
    required String id,
    required String opId,
    required String text,
    List<Map<String, String>> images = const [],
    String? scope,
    String? mode,
    String? expectedTurnId,
    String? expectedRevision,
    String? cliTurn,
    String? desktopBinding,
    String? desktopTurn,
  }) => throw UnimplementedError();

  @override
  Future<WorkbenchCommandResponse> stopTask({
    required WorkbenchAgent agent,
    required String id,
    required String opId,
    String? scope,
    String? expectedTurnId,
    String? expectedRevision,
    String? cliTurn,
    String? desktopBinding,
    String? desktopTurn,
  }) => throw UnimplementedError();

  @override
  Future<WorkbenchLogs> getLogs({int limit = 200}) async => const WorkbenchLogs(ok: true, lines: []);

  @override
  Future<AppVerifyResponse> verifyAppPath({
    required String app,
    required String path,
    String? kind,
    String? packageFamilyName,
    String? aumid,
    String? runtime,
  }) async => AppVerifyResponse(ok: true, verified: true, path: path, resolvedPath: path);

  @override
  Future<AppBrowseResponse> browseAppPath({required String app, String? currentPath}) async =>
      const AppBrowseResponse(ok: true, cancelled: true);

  @override
  Future<AppSaveBindingResponse> saveAppBinding(Map<String, dynamic> request) async =>
      const AppSaveBindingResponse(ok: true, saved: true);

  @override
  Future<AppActionResponse> resetAppAuto({required String app}) async => const AppActionResponse(ok: true);

  @override
  Future<AppActionResponse> launchApp({
    required String app,
    String? taskId,
    String? workspace,
    String? scope,
  }) async => const AppActionResponse(ok: true);

  @override
  Future<AppActionResponse> openClaudeDialog() async => const AppActionResponse(ok: true);

  @override
  Future<AppActionResponse> startGateway() async => const AppActionResponse(ok: true);

  @override
  Future<AppActionResponse> stopGateway() async => const AppActionResponse(ok: true);

  @override
  Future<AppActionResponse> openManager() async => const AppActionResponse(ok: true);

  @override
  Future<AppActionResponse> openLogsFolder() async => const AppActionResponse(ok: true);

  @override
  Future<AppActionResponse> openPhonePreview() async => const AppActionResponse(ok: true);

  @override
  Future<AppActionResponse> copyText(String text) async => const AppActionResponse(ok: true);

  @override
  Future<AppActionResponse> openExternal(String url) async => const AppActionResponse(ok: true);
}

void main() {
  test('isStatusOnlyProviderProbe matches only exact status-only /network/read probes', () {
    final statusOnly = WorkbenchProviderSummary.fromJson(const {
      'agent': 'codex',
      'status': 'ready',
      'statusLabel': '已连接',
      'totalLoaded': 0,
      'partial': true,
      'partialReason': '仅检查连接，未读取任务。',
    });
    expect(isStatusOnlyProviderProbe(statusOnly), isTrue);

    final genuinePartial = WorkbenchProviderSummary.fromJson(const {
      'agent': 'claude',
      'status': 'degraded',
      'statusLabel': '部分同步',
      'totalLoaded': 0,
      'partial': true,
      'partialReason': 'WSL 项目待核实',
    });
    expect(isStatusOnlyProviderProbe(genuinePartial), isFalse);

    final loadedPartial = WorkbenchProviderSummary.fromJson(const {
      'agent': 'codex',
      'status': 'ready',
      'statusLabel': '已连接',
      'totalLoaded': 3,
      'partial': true,
      'partialReason': '仅检查连接，未读取任务。',
    });
    expect(isStatusOnlyProviderProbe(loadedPartial), isFalse);
    expect(isStatusOnlyProviderProbe(null), isFalse);
  });

  test('AppsDiscoveryPayload toJson/fromJson round-trips all nested models cleanly', () {
    final original = _NetworkCacheMockBridge.defaultDiscovery(codexBridge: true, codexSessions: true);
    final decoded = AppsDiscoveryPayload.fromJson(
      jsonDecode(jsonEncode(original.toJson())) as Map<String, dynamic>,
    );
    expect(decoded.ok, isTrue);
    expect(decoded.scannedAt, original.scannedAt);
    expect(decoded.codex.selectedPath, original.codex.selectedPath);
    expect(decoded.codex.candidates.single.packageFamilyName, 'OpenAI.Codex_2p2nqsd0c76g0');
    expect(decoded.claudeEnv?.nativeProjects.single.cwd, r'E:\Work\Demo');
    expect(decoded.claudeEnv?.wslDistrosAvailable, const ['Ubuntu-24.04']);
  });

  testWidgets(
    'Status-only /network/read snapshot renders green dot + 桥接已连通 · 可读到会话 while genuine partial/degraded keeps amber 会话待核实',
    (tester) async {
      tester.view.physicalSize = const Size(1280, 900);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.reset);

      final bridge = _NetworkCacheMockBridge(
        networkProviders: const [
          {
            'agent': 'codex',
            'label': 'Codex',
            'status': 'ready',
            'statusLabel': '已连接',
            'totalLoaded': 0,
            'partial': true,
            'partialReason': '仅检查连接，未读取任务。',
          },
          {
            'agent': 'antigravity',
            'label': 'Antigravity',
            'status': 'online',
            'statusLabel': '在线',
            'totalLoaded': 0,
            'partial': true,
            'partialReason': '仅检查连接，未读取任务。',
          },
          {
            'agent': 'claude',
            'label': 'Claude',
            'status': 'degraded',
            'statusLabel': '部分同步',
            'totalLoaded': 0,
            'partial': true,
            'partialReason': 'WSL 项目待核实',
          },
        ],
      );

      final controller = WorkbenchController(bridge: bridge, autoStart: true);
      await tester.pumpWidget(AgentRelayDesktopApp(controller: controller));
      await tester.pumpAndSettle();

      controller.setSection(DesktopSection.apps);
      await tester.pumpAndSettle();

      final codexRow = find.byKey(const ValueKey('app-row-codex'));
      final agRow = find.byKey(const ValueKey('app-row-antigravity'));
      final claudeRow = find.byKey(const ValueKey('app-row-claude'));
      expect(codexRow, findsOneWidget);
      expect(agRow, findsOneWidget);
      expect(claudeRow, findsOneWidget);

      final colors = DshColors.of(tester.element(codexRow));

      // Codex & Antigravity status-only healthy probes -> GREEN dot + "桥接已连通 · 可读到会话" (NO "会话待核实"!)
      final codexDot = tester.widget<StatusDot>(find.descendant(of: codexRow, matching: find.byType(StatusDot)));
      expect(codexDot.color, colors.success, reason: 'Healthy status-only Codex probe must show green dot');
      expect(find.descendant(of: codexRow, matching: find.textContaining('桥接已连通 · 可读到会话')), findsOneWidget);
      expect(find.descendant(of: codexRow, matching: find.textContaining('会话待核实')), findsNothing);

      final agDot = tester.widget<StatusDot>(find.descendant(of: agRow, matching: find.byType(StatusDot)));
      expect(agDot.color, colors.success, reason: 'Healthy status-only Antigravity probe must show green dot');
      expect(find.descendant(of: agRow, matching: find.textContaining('桥接已连通 · 可读到会话')), findsOneWidget);
      expect(find.descendant(of: agRow, matching: find.textContaining('会话待核实')), findsNothing);

      // Genuine degraded/partial Claude -> AMBER dot + "会话待核实"
      final claudeDot = tester.widget<StatusDot>(find.descendant(of: claudeRow, matching: find.byType(StatusDot)));
      expect(claudeDot.color, colors.warning, reason: 'Genuine degraded/partial Claude must keep amber dot');
      expect(find.descendant(of: claudeRow, matching: find.textContaining('会话待核实')), findsOneWidget);

      // Expand Codex row -> 6-flag strip also shows green 桥接已连通 & 可读到会话 without misleading partial note
      await tester.tap(codexRow);
      await tester.pumpAndSettle();
      final codexCard = find.byKey(const ValueKey('app-card-codex'));
      expect(find.descendant(of: codexCard, matching: find.text('桥接已连通')), findsOneWidget);
      expect(find.descendant(of: codexCard, matching: find.text('可读到会话')), findsOneWidget);
      expect(find.descendant(of: codexCard, matching: find.textContaining('仅检查连接，未读取任务')), findsNothing);

      await tester.pumpWidget(const SizedBox.shrink());
      controller.dispose();
    },
  );

  test(
    'Controller respects prior explicit failure / partial-0 in _taskCache when later overlaid by status-only /network/read',
    () async {
      final bridge = _NetworkCacheMockBridge(
        networkProviders: const [
          {
            'agent': 'codex',
            'label': 'Codex',
            'status': 'ready',
            'statusLabel': '已连接',
            'totalLoaded': 0,
            'partial': true,
            'partialReason': '仅检查连接，未读取任务。',
          },
          {
            'agent': 'antigravity',
            'label': 'Antigravity',
            'status': 'ready',
            'statusLabel': '已连接',
            'totalLoaded': 0,
            'partial': true,
            'partialReason': '仅检查连接，未读取任务。',
          },
        ],
        taskProviders: const [
          {
            'agent': 'codex',
            'label': 'Codex',
            'status': 'degraded',
            'statusLabel': '部分同步',
            'totalLoaded': 0,
            'partial': true,
            'partialReason': 'Codex 列表读取超时',
          },
          {
            'agent': 'antigravity',
            'label': 'Antigravity',
            'status': 'ready',
            'statusLabel': '已连接',
            'totalLoaded': 2,
            'partial': false,
          },
        ],
      );

      final ctrl = WorkbenchController(bridge: bridge, autoStart: true);
      try {
        await Future<void>.delayed(const Duration(milliseconds: 30));
        expect(ctrl.discovery!.codex.sessionsReadable, isTrue);

        // Switch to Tasks tab -> loads _taskCache where Codex explicitly failed/partial-0
        ctrl.setSection(DesktopSection.tasks);
        await Future<void>.delayed(const Duration(milliseconds: 30));
        expect(ctrl.discovery!.codex.sessionsReadable, isFalse);
        expect(ctrl.discovery!.antigravity.sessionsReadable, isTrue);

        // Switch back to Apps tab -> /network/read returns status-only probe, must respect _taskCache failure for Codex!
        ctrl.setSection(DesktopSection.apps);
        await Future<void>.delayed(const Duration(milliseconds: 30));
        expect(ctrl.discovery!.codex.bridgeConnected, isTrue);
        expect(ctrl.discovery!.codex.sessionsReadable, isFalse);
        expect(ctrl.discovery!.antigravity.bridgeConnected, isTrue);
        expect(ctrl.discovery!.antigravity.sessionsReadable, isTrue);
      } finally {
        ctrl.dispose();
      }
    },
  );

  testWidgets(
    'Cached ar_desktop_apps_cache_v1 hydrates immediately, WebView2 NetworkBridge prewarms scanApps(force: false), and tab switches do not re-scan',
    (tester) async {
      tester.view.physicalSize = const Size(1280, 900);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.reset);

      final cachedPayload = _NetworkCacheMockBridge.defaultDiscovery(
        scannedAt: '2026-12-31T05:00:00Z',
        codexBridge: true,
        codexSessions: true,
      );
      final freshPayload = _NetworkCacheMockBridge.defaultDiscovery(
        scannedAt: '2026-12-31T06:15:00Z',
        codexBridge: true,
        codexSessions: true,
        agBridge: true,
        agSessions: true,
      );
      final scanCompleter = Completer<AppsDiscoveryPayload>();

      final bridge = _NetworkCacheMockBridge(
        initialSettings: {
          'ar_desktop_apps_cache_v1': jsonEncode(cachedPayload.toJson()),
        },
        pendingScanCompleter: scanCompleter,
        discoveryPayload: freshPayload,
        networkProviders: const [
          {
            'agent': 'codex',
            'label': 'Codex',
            'status': 'ready',
            'statusLabel': '已连接',
            'totalLoaded': 0,
            'partial': true,
            'partialReason': '仅检查连接，未读取任务。',
          },
          {
            'agent': 'antigravity',
            'label': 'Antigravity',
            'status': 'ready',
            'statusLabel': '已连接',
            'totalLoaded': 0,
            'partial': true,
            'partialReason': '仅检查连接，未读取任务。',
          },
        ],
      );

      final controller = WorkbenchController(bridge: bridge, autoStart: true);

      // 1. Hydrated synchronously on construction before any async scan completes!
      expect(controller.discovery, isNotNull);
      expect(controller.discovery!.scannedAt, '2026-12-31T05:00:00Z');
      expect(controller.discovery!.codex.selectedPath, cachedPayload.codex.selectedPath);

      await tester.pumpWidget(AgentRelayDesktopApp(controller: controller));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 50));

      // 2. Startup prewarm already invoked scanApps(force: false) even on WebView2 NetworkBridge (gateway section)!
      expect(controller.section, DesktopSection.gateway);
      expect(bridge.scanCalls, 1);
      expect(bridge.scanForceArgs, [false]);
      expect(controller.scanningApps, isTrue);

      // 3. Entering AppsPathsPage while background refresh is still in-flight renders cached cards cleanly (NO skeleton flash!)
      controller.setSection(DesktopSection.apps);
      await tester.pump();
      expect(find.byKey(const ValueKey('app-row-codex')), findsOneWidget);
      expect(find.text('正在异步扫描本机可信安装…'), findsNothing);
      final rescanBtnBusy = tester.widget<GlassCircleButton>(find.byKey(const ValueKey('apps-rescan-btn')));
      expect(rescanBtnBusy.busy, isTrue);
      expect(bridge.scanCalls, 1, reason: 'In-flight startup prewarm must not be duplicated on tab switch');

      // 4. Complete background prewarm -> updates cards and writes fresh cache to ar_desktop_apps_cache_v1
      scanCompleter.complete(freshPayload);
      await tester.pumpAndSettle();
      expect(controller.scanningApps, isFalse);
      expect(controller.discovery!.scannedAt, '2026-12-31T06:15:00Z');
      final persisted = jsonDecode(bridge.settings['ar_desktop_apps_cache_v1']!) as Map<String, dynamic>;
      expect(persisted['scannedAt'], '2026-12-31T06:15:00Z');

      // 5. Subsequent tab switches away and back into AppsPathsPage do NOT re-scan!
      controller.setSection(DesktopSection.gateway);
      await tester.pumpAndSettle();
      controller.setSection(DesktopSection.apps);
      await tester.pumpAndSettle();
      controller.setSection(DesktopSection.devices);
      await tester.pumpAndSettle();
      controller.setSection(DesktopSection.apps);
      await tester.pumpAndSettle();
      expect(bridge.scanCalls, 1, reason: 'Subsequent tab switches into AppsPathsPage must NOT re-scan');

      // 6. Explicit click on Rescan button triggers scanApps(force: true)
      await tester.tap(find.byKey(const ValueKey('apps-rescan-btn')));
      await tester.pumpAndSettle();
      expect(bridge.scanCalls, 2);
      expect(bridge.scanForceArgs, [false, true]);

      await tester.pumpWidget(const SizedBox.shrink());
      controller.dispose();
    },
  );
}
