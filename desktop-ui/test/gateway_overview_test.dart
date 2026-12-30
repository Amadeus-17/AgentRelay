import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:agentrelay_desktop_ui/bridge/workbench_bridge.dart';
import 'package:agentrelay_desktop_ui/models/workbench_models.dart';
import 'package:agentrelay_desktop_ui/state/workbench_controller.dart';
import 'package:agentrelay_desktop_ui/theme/theme.dart';
import 'package:agentrelay_desktop_ui/views/gateway_overview.dart';

class _StubBridge extends WorkbenchBridge {
  @override
  String get mode => 'webview2';

  @override
  bool get isDocumentHidden => false;

  @override
  Future<HostInfoPayload> getHostInfo() async =>
      const HostInfoPayload(mode: 'webview2', gatewayOnline: true);

  @override
  Future<WorkbenchSnapshot> getSnapshot({bool fresh = false}) async =>
      const WorkbenchSnapshot(
        ok: true,
        generatedAt: '',
        gateway: WorkbenchGatewayInfo(online: true),
        providers: [],
        tasks: [],
        partial: false,
        warnings: [],
        devices: [],
      );

  @override
  Future<WorkbenchTaskDetail> getTaskDetail({
    required WorkbenchAgent agent,
    required String id,
    String? scope,
  }) =>
      throw UnimplementedError();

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
  }) =>
      throw UnimplementedError();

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
  }) =>
      throw UnimplementedError();

  @override
  Future<WorkbenchLogs> getLogs({int limit = 200}) async =>
      const WorkbenchLogs(ok: true, lines: []);

  @override
  Future<AppsDiscoveryPayload> scanApps({bool force = false}) async =>
      AppsDiscoveryPayload(
        ok: true,
        codex: AppBindingRecord.empty('codex', 'Codex Desktop'),
        antigravity: AppBindingRecord.empty('antigravity', 'Antigravity'),
        claude: AppBindingRecord.empty('claude', 'Claude'),
      );

  @override
  Future<AppVerifyResponse> verifyAppPath({
    required String app,
    required String path,
    String? kind,
    String? packageFamilyName,
    String? aumid,
    String? runtime,
  }) async =>
      const AppVerifyResponse(ok: false, verified: false);

  @override
  Future<AppBrowseResponse> browseAppPath({
    required String app,
    String? currentPath,
  }) async =>
      const AppBrowseResponse(ok: false, cancelled: true);

  @override
  Future<AppSaveBindingResponse> saveAppBinding(Map<String, dynamic> request) async =>
      const AppSaveBindingResponse(ok: false);

  @override
  Future<AppActionResponse> resetAppAuto({required String app}) async =>
      const AppActionResponse(ok: false);

  @override
  Future<AppActionResponse> launchApp({
    required String app,
    String? taskId,
    String? workspace,
    String? scope,
  }) async =>
      const AppActionResponse(ok: false);

  @override
  Future<AppActionResponse> openClaudeDialog() async =>
      const AppActionResponse(ok: false);

  @override
  Future<AppActionResponse> startGateway() async =>
      const AppActionResponse(ok: true);

  @override
  Future<AppActionResponse> stopGateway() async =>
      const AppActionResponse(ok: true);

  @override
  Future<AppActionResponse> openManager() async =>
      const AppActionResponse(ok: true);

  @override
  Future<AppActionResponse> openLogsFolder() async =>
      const AppActionResponse(ok: true);

  @override
  Future<AppActionResponse> openPhonePreview() async =>
      const AppActionResponse(ok: true);

  @override
  Future<AppActionResponse> copyText(String text) async =>
      const AppActionResponse(ok: true);

  @override
  Future<AppActionResponse> openExternal(String url) async =>
      const AppActionResponse(ok: true);

  @override
  void Function() subscribe(void Function(HostPushEvent event) listener) =>
      () {};

  @override
  void setStreamActive(bool active) {}

  @override
  String readLocalSetting(String key) => '';

  @override
  void writeLocalSetting(String key, String value) {}

  @override
  void dismissBootShell() {}

  @override
  void dispose() {}
}

WorkbenchController _makeController({
  required List<Map<String, dynamic>> providers,
  bool online = true,
  bool passwordConfigured = true,
  bool phoneLanReady = true,
}) {
  final controller = WorkbenchController(bridge: _StubBridge(), autoStart: false);
  controller.gatewayOnline = online;
  controller.snapshot = WorkbenchSnapshot(
    ok: true,
    generatedAt: '2026-12-30T12:00:00.000Z',
    gateway: WorkbenchGatewayInfo(
      online: online,
      version: '0.8.2',
      hostname: 'test-pc',
      passwordConfigured: passwordConfigured,
      phoneLanReady: phoneLanReady,
      lanUrls: phoneLanReady ? const ['https://192.168.1.10:4545'] : const [],
    ),
    providers: providers.map(WorkbenchProviderSummary.fromJson).toList(),
    tasks: const [],
    partial: false,
    warnings: const [],
    devices: const [],
  );
  return controller;
}

Widget _wrap(Widget child) => MaterialApp(
      theme: buildLightTheme(),
      home: Scaffold(body: child),
    );

void main() {
  testWidgets(
      'passive Claude starting ("已配置，连接待核实") hides top warning banner and renders neutral "已配置 · 按需连接"',
      (tester) async {
    tester.view.physicalSize = const Size(1280, 960);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.reset);

    final controller = _makeController(providers: [
      {'agent': 'codex', 'status': 'ready', 'statusLabel': '已连接'},
      {'agent': 'antigravity', 'status': 'ready', 'statusLabel': '已连接'},
      {'agent': 'claude', 'status': 'starting', 'statusLabel': '已配置，连接待核实'},
    ]);
    addTearDown(controller.dispose);

    await tester.pumpWidget(_wrap(GatewayOverview(controller: controller)));
    await tester.pumpAndSettle();

    expect(find.text('部分应用尚未就绪，请查看应用状态。'), findsNothing);
    expect(find.byKey(const ValueKey('overview-warning-banner')), findsNothing);
    expect(find.text('已配置 · 按需连接'), findsOneWidget);
    expect(find.text('已配置，连接待核实'), findsNothing);

    final codexLine = tester.widget<StatusLine>(
        find.byKey(const ValueKey('overview-provider-codex')));
    final agLine = tester.widget<StatusLine>(
        find.byKey(const ValueKey('overview-provider-antigravity')));
    final claudeLine = tester.widget<StatusLine>(
        find.byKey(const ValueKey('overview-provider-claude')));
    expect(codexLine.good, isTrue);
    expect(codexLine.status, '已就绪');
    expect(agLine.good, isTrue);
    expect(agLine.status, '已就绪');
    expect(claudeLine.good, isNull);
    expect(claudeLine.status, '已配置 · 按需连接');
  });

  testWidgets(
      'restarting/unconfigured/single-offline with another ready assistant hides top banner while preserving neutral vs warning row states',
      (tester) async {
    tester.view.physicalSize = const Size(1280, 960);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.reset);

    final controller = _makeController(providers: [
      {'agent': 'codex', 'status': 'online', 'statusLabel': '在线'},
      {'agent': 'antigravity', 'status': 'restarting', 'statusLabel': '重启中'},
      {'agent': 'claude', 'status': 'unconfigured', 'statusLabel': '未启用'},
    ]);
    addTearDown(controller.dispose);

    await tester.pumpWidget(_wrap(GatewayOverview(controller: controller)));
    await tester.pumpAndSettle();

    expect(find.byKey(const ValueKey('overview-warning-banner')), findsNothing);
    expect(
      tester
          .widget<StatusLine>(
              find.byKey(const ValueKey('overview-provider-antigravity')))
          .good,
      isNull,
    );
    expect(
      tester
          .widget<StatusLine>(
              find.byKey(const ValueKey('overview-provider-claude')))
          .good,
      isNull,
    );
  });

  testWidgets(
      'provider status == error shows top warning banner and marks errored row as warning',
      (tester) async {
    tester.view.physicalSize = const Size(1280, 960);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.reset);

    final controller = _makeController(providers: [
      {'agent': 'codex', 'status': 'ready', 'statusLabel': '已连接'},
      {'agent': 'antigravity', 'status': 'ready', 'statusLabel': '已连接'},
      {'agent': 'claude', 'status': 'error', 'statusLabel': '连接异常'},
    ]);
    addTearDown(controller.dispose);

    await tester.pumpWidget(_wrap(GatewayOverview(controller: controller)));
    await tester.pumpAndSettle();

    expect(find.byKey(const ValueKey('overview-warning-banner')), findsOneWidget);
    expect(find.text('部分应用尚未就绪，请查看应用状态。'), findsOneWidget);
    final claudeLine = tester.widget<StatusLine>(
        find.byKey(const ValueKey('overview-provider-claude')));
    expect(claudeLine.good, isFalse);
    expect(claudeLine.status, '连接异常');
  });

  testWidgets(
      'all-offline providers (ok == 0 with offline) still shows top warning banner and marks offline rows as warning',
      (tester) async {
    tester.view.physicalSize = const Size(1280, 960);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.reset);

    final controller = _makeController(providers: [
      {'agent': 'codex', 'status': 'offline', 'statusLabel': '未连接'},
      {'agent': 'antigravity', 'status': 'offline', 'statusLabel': '未连接'},
      {'agent': 'claude', 'status': 'unconfigured', 'statusLabel': '未启用'},
    ]);
    addTearDown(controller.dispose);

    await tester.pumpWidget(_wrap(GatewayOverview(controller: controller)));
    await tester.pumpAndSettle();

    expect(find.byKey(const ValueKey('overview-warning-banner')), findsOneWidget);
    expect(find.text('部分应用尚未就绪，请查看应用状态。'), findsOneWidget);
    expect(
      tester
          .widget<StatusLine>(
              find.byKey(const ValueKey('overview-provider-codex')))
          .good,
      isFalse,
    );
    expect(
      tester
          .widget<StatusLine>(
              find.byKey(const ValueKey('overview-provider-claude')))
          .good,
      isNull,
    );
  });

  testWidgets(
      'gateway offline, missing password, and unavailable phone entry keep top warning banner',
      (tester) async {
    tester.view.physicalSize = const Size(1280, 960);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.reset);

    final readyProviders = [
      {'agent': 'codex', 'status': 'ready', 'statusLabel': '已连接'},
    ];

    final cOffline =
        _makeController(providers: readyProviders, online: false);
    addTearDown(cOffline.dispose);
    await tester.pumpWidget(_wrap(GatewayOverview(controller: cOffline)));
    await tester.pumpAndSettle();
    expect(find.text('本机网关暂时无法连接，设备状态待核实。'), findsOneWidget);

    final cNoPass =
        _makeController(providers: readyProviders, passwordConfigured: false);
    addTearDown(cNoPass.dispose);
    await tester.pumpWidget(_wrap(GatewayOverview(controller: cNoPass)));
    await tester.pumpAndSettle();
    expect(find.text('首次配对前请设置访问密码。'), findsOneWidget);

    final cNoPhone =
        _makeController(providers: readyProviders, phoneLanReady: false);
    addTearDown(cNoPhone.dispose);
    await tester.pumpWidget(_wrap(GatewayOverview(controller: cNoPhone)));
    await tester.pumpAndSettle();
    expect(find.text('尚无可用手机入口，检查网络连接。'), findsOneWidget);
  });

  testWidgets(
      'Batch 3: separates allowed routes ("自动 · 仅自建中继已启用"), entry readiness, active mobile route, and 3 independent timing rows',
      (tester) async {
    tester.view.physicalSize = const Size(1280, 1200);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.reset);

    // Case 1: Only self-hosted relay enabled under preferred=auto; unmeasured timings stay "—"
    final cEmpty = WorkbenchController(bridge: _StubBridge(), autoStart: false);
    addTearDown(cEmpty.dispose);
    cEmpty.gatewayOnline = true;
    cEmpty.networkConfig = const {
      'revision': 1,
      'lanEnabled': false,
      'tailscaleEnabled': false,
      'relayEnabled': true,
      'discoveryEnabled': false,
      'preferred': 'auto',
    };
    cEmpty.relayNodes = const [];
    cEmpty.snapshot = WorkbenchSnapshot(
      ok: true,
      generatedAt: '2026-12-30T14:28:00.000Z',
      gateway: const WorkbenchGatewayInfo(
        online: true,
        version: '0.8.2',
        hostname: 'test-pc',
        passwordConfigured: true,
        phoneLanReady: true,
        relayReady: true,
        relayConnectedCount: 1,
        lastMobileReceiptAt: null,
      ),
      providers: [
        WorkbenchProviderSummary.fromJson(
            {'agent': 'codex', 'status': 'ready', 'statusLabel': '已连接'}),
      ],
      tasks: const [],
      partial: false,
      warnings: const [],
      devices: [
        WorkbenchDeviceSummary.fromJson({
          'id': 'dev-1',
          'name': 'AgentRelay · Android',
          'platform': 'Android',
          'connected': true,
          'transport': '自建中继',
          'relayRegion': '香港中继',
          'path': 'relay',
        }),
      ],
    );

    await tester.pumpWidget(_wrap(GatewayOverview(controller: cEmpty)));
    await tester.pumpAndSettle();

    expect(
      tester
          .widget<StatusLine>(
              find.byKey(const ValueKey('overview-allowed-routes')))
          .status,
      '自动 · 仅自建中继已启用',
    );
    expect(
      tester
          .widget<StatusLine>(
              find.byKey(const ValueKey('overview-entry-readiness')))
          .status,
      '已就绪 · 自建中继',
    );
    expect(
      tester
          .widget<StatusLine>(
              find.byKey(const ValueKey('overview-active-mobile-route')))
          .status,
      contains('自建中继'),
    );
    // Unmeasured timings MUST stay "—" and never be fabricated from each other
    expect(
      tester
          .widget<StatusLine>(
              find.byKey(const ValueKey('overview-timing-connect')))
          .status,
      '—',
    );
    expect(
      tester
          .widget<StatusLine>(
              find.byKey(const ValueKey('overview-timing-verify')))
          .status,
      '—',
    );
    expect(
      tester
          .widget<StatusLine>(
              find.byKey(const ValueKey('overview-timing-receipt')))
          .status,
      '—',
    );

    // Case 2: Populated independent timings display connect latency, verify total duration, and actual mobile receipt separately
    final cTimed = WorkbenchController(bridge: _StubBridge(), autoStart: false);
    addTearDown(cTimed.dispose);
    cTimed.gatewayOnline = true;
    cTimed.networkConfig = cEmpty.networkConfig;
    cTimed.relayNodes = const [
      {
        'id': 'hk-1',
        'name': '香港中继',
        'enabled': true,
        'connected': true,
        'lastConnectMs': 236,
        'lastVerifiedAt': 1767076080000,
        'lastVerifyRttMs': 4343,
      },
    ];
    cTimed.snapshot = WorkbenchSnapshot(
      ok: true,
      generatedAt: '2026-12-30T14:28:00.000Z',
      gateway: const WorkbenchGatewayInfo(
        online: true,
        version: '0.8.2',
        hostname: 'test-pc',
        passwordConfigured: true,
        phoneLanReady: true,
        relayReady: true,
        relayConnectedCount: 1,
        lastMobileReceiptAt: '2026-12-30T06:28:00.000Z',
      ),
      providers: cEmpty.snapshot!.providers,
      tasks: const [],
      partial: false,
      warnings: const [],
      devices: cEmpty.snapshot!.devices,
    );

    await tester.pumpWidget(_wrap(GatewayOverview(controller: cTimed)));
    await tester.pumpAndSettle();

    expect(
      tester
          .widget<StatusLine>(
              find.byKey(const ValueKey('overview-timing-connect')))
          .status,
      '236 ms',
    );
    expect(
      tester
          .widget<StatusLine>(
              find.byKey(const ValueKey('overview-timing-verify')))
          .status,
      '4343 ms',
    );
    final receiptStatus = tester
        .widget<StatusLine>(
            find.byKey(const ValueKey('overview-timing-receipt')))
        .status;
    expect(receiptStatus, isNot('—'));
    expect(receiptStatus, isNot(contains('236')));
    expect(receiptStatus, isNot(contains('4343')));
    expect(find.textContaining('往返'), findsNothing);
  });
}
