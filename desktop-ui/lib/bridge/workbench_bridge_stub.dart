// Stub transport used only when compiling/running on Dart VM (e.g. flutter test).

import '../models/workbench_models.dart';
import 'workbench_bridge.dart';

WorkbenchBridge createPlatformBridge() => _StubWorkbenchBridge();

class _StubWorkbenchBridge implements WorkbenchBridge {
  final _storage = <String, String>{};

  @override
  String get mode => 'stub';

  @override
  bool get isDocumentHidden => false;

  @override
  Future<HostInfoPayload> getHostInfo() async => const HostInfoPayload(mode: 'stub');

  @override
  Future<WorkbenchSnapshot> getSnapshot({bool fresh = false}) async => const WorkbenchSnapshot(
    ok: false,
    generatedAt: '',
    gateway: WorkbenchGatewayInfo(online: false),
    providers: [],
    tasks: [],
    partial: true,
    warnings: ['未连接桌面宿主。'],
    devices: [],
  );

  @override
  Future<WorkbenchTaskDetail> getTaskDetail({
    required WorkbenchAgent agent,
    required String id,
    String? scope,
  }) async => WorkbenchTaskDetail(
    ok: false,
    identityKey: '${agent.wire}|${scope ?? ''}|$id',
    agent: agent,
    id: id,
    title: id,
    project: '',
    state: WorkbenchTaskState.unknown,
    rawState: 'unknown',
    stateLabel: '未知',
    group: WorkbenchTaskGroup.idle,
    fetchedAt: '',
    openHint: WorkbenchOpenHint.fromJson(null, agent),
    messages: const [],
    error: '未连接桌面宿主。',
  );

  @override
  Future<WorkbenchCommandResponse> sendMessage({
    required WorkbenchAgent agent,
    required String id,
    required String opId,
    required String text,
    List<Map<String,String>> images = const [],
    String? scope,
    String? mode,
    String? expectedTurnId,
    String? expectedRevision,
    String? cliTurn,
    String? desktopBinding,
    String? desktopTurn,
  }) async => const WorkbenchCommandResponse(ok: false, code: 'stub', error: 'Stub bridge');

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
  }) async => const WorkbenchCommandResponse(ok: false, code: 'stub', error: 'Stub bridge');

  @override
  Future<WorkbenchLogs> getLogs({int limit = 200}) async => const WorkbenchLogs(ok: true, lines: []);

  @override
  Future<AppsDiscoveryPayload> scanApps({bool force = false}) async => AppsDiscoveryPayload(
    ok: false,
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
  }) async => const AppVerifyResponse(ok: false, verified: false, error: 'Stub bridge');

  @override
  Future<AppBrowseResponse> browseAppPath({required String app, String? currentPath}) async =>
      const AppBrowseResponse(ok: false, cancelled: true);

  @override
  Future<AppSaveBindingResponse> saveAppBinding(Map<String, dynamic> request) async =>
      const AppSaveBindingResponse(ok: false, error: 'Stub bridge');

  @override
  Future<AppActionResponse> resetAppAuto({required String app}) async =>
      const AppActionResponse(ok: false, error: 'Stub bridge');

  @override
  Future<AppActionResponse> launchApp({
    required String app,
    String? taskId,
    String? workspace,
    String? scope,
  }) async => const AppActionResponse(ok: false, error: 'Stub bridge');

  @override
  Future<AppActionResponse> openClaudeDialog() async => const AppActionResponse(ok: false, error: 'Stub bridge');

  @override
  Future<AppActionResponse> startGateway() async => const AppActionResponse(ok: false, error: 'Stub bridge');

  @override
  Future<AppActionResponse> stopGateway() async => const AppActionResponse(ok: false, error: 'Stub bridge');

  @override
  Future<AppActionResponse> openManager() async => const AppActionResponse(ok: false, error: 'Stub bridge');

  @override
  Future<AppActionResponse> openLogsFolder() async => const AppActionResponse(ok: false, error: 'Stub bridge');

  @override
  Future<AppActionResponse> openPhonePreview() async => const AppActionResponse(ok: false, error: 'Stub bridge');

  @override
  Future<AppActionResponse> copyText(String text) async => const AppActionResponse(ok: true, message: '已复制');

  @override
  Future<AppActionResponse> openExternal(String url) async => const AppActionResponse(ok: true);

  @override
  void Function() subscribe(void Function(HostPushEvent event) listener) => () {};

  @override
  void setStreamActive(bool active) {}

  @override
  String readLocalSetting(String key) => _storage[key] ?? '';

  @override
  void writeLocalSetting(String key, String value) => _storage[key] = value;

  @override
  void dismissBootShell() {}

  @override
  void dispose() {}
}
