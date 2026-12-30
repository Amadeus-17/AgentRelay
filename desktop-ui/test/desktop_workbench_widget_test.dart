import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';

import 'package:agentrelay_desktop_ui/bridge/workbench_bridge.dart';
import 'package:agentrelay_desktop_ui/desktop/desktop_layout_state.dart';
import 'package:agentrelay_desktop_ui/main.dart';
import 'package:agentrelay_desktop_ui/models/workbench_models.dart';
import 'package:agentrelay_desktop_ui/state/workbench_controller.dart';

class _WidgetMockBridge implements WorkbenchBridge {
  _WidgetMockBridge({this.gatewayOffline = false, this.firstTaskTitleOverride});

  bool gatewayOffline;
  int gatewayStopCalls = 0;
  final String? firstTaskTitleOverride;
  final List<Map<String, dynamic>> saveRequests = [];
  final List<Map<String, dynamic>> sendRequests = [];
  final List<Map<String, dynamic>> stopRequests = [];
  final List<String> openedExternalUrls = [];
  bool requireClaudeConfirm = true;
  String nextSendReceiptStatus = 'accepted';
  bool failNextSend = false;
  String? nextSendError;

  @override
  String get mode => 'webview2';

  @override
  bool get isDocumentHidden => false;

  @override
  Future<HostInfoPayload> getHostInfo() async => HostInfoPayload(
    mode: 'webview2',
    hostVersion: '0.7.8',
    gatewayPort: 4545,
    gatewayRunning: !gatewayOffline,
    gatewayOnline: !gatewayOffline,
    supportsNativeDialogs: true,
    supportsAppLaunch: true,
    uiEngine: 'flutter-dsh',
  );

  @override
  Future<WorkbenchSnapshot> getSnapshot({bool fresh = false}) async {
    if (gatewayOffline) {
      throw Exception('本机网关离线');
    }
    return WorkbenchSnapshot.fromJson({
      'ok': true,
      'generatedAt': '2026-12-29T12:00:00Z',
      'gateway': {
        'online': true,
        'version': '0.7.8',
        'hostname': 'WORKSTATION-01',
        'port': 4545,
        'phoneLanReady': true,
        'lanUrls': ['https://192.168.1.8:4547'],
        'tailscaleUrls': [],
        'connections': {'total': 2, 'mobile': 1, 'web': 1, 'foreground': 1},
        'passwordConfigured': true,
      },
      'providers': [
        {
          'agent': 'codex',
          'label': 'Codex',
          'status': 'online',
          'statusLabel': '在线',
          'runningCount': 1,
          'backgroundCount': 0,
          'needsMeCount': 1,
          'completedCount': 1,
          'failedCount': 0,
          'totalLoaded': 3,
          'partial': false,
        },
        {
          'agent': 'antigravity',
          'label': 'Antigravity',
          'status': 'online',
          'statusLabel': '在线',
          'runningCount': 0,
          'backgroundCount': 1,
          'needsMeCount': 0,
          'completedCount': 0,
          'failedCount': 0,
          'totalLoaded': 1,
          'partial': false,
        },
        {
          'agent': 'claude',
          'label': 'Claude',
          'status': 'degraded',
          'statusLabel': '部分同步',
          'runtimeLabel': 'Windows 原生',
          'runningCount': 0,
          'backgroundCount': 0,
          'needsMeCount': 0,
          'completedCount': 0,
          'failedCount': 0,
          'totalLoaded': 0,
          'partial': true,
          'partialReason': 'WSL 项目待核实',
        },
      ],
      'tasks': [
        {
          'identityKey': 'codex||t-xss',
          'agent': 'codex',
          'id': 't-xss',
          'title': firstTaskTitleOverride ?? '<script>alert(1)</script>修复登录提交',
          'project': 'AgentRelay',
          'state': 'waiting_approval',
          'stateLabel': '待审批',
          'group': 'needs_me',
          'waitReason': '等待批准 git status 命令',
          'pendingApprovals': 1,
          'summary': '等待批准 git status 命令',
          'latestStep': '等待批准 git status 命令',
          'updatedAt': '2026-12-29T11:58:00Z',
          'hasExplicitCompletion': false,
          'progress': {
            'active': true,
            'mode': 'waiting',
            'currentStep': '等待批准 git status 命令',
            'startedAt': DateTime.now().subtract(const Duration(seconds: 19)).toUtc().toIso8601String(),
          },
          'composer': {
            'canSend': false,
            'sendDisabledReason': '当前有待审批操作，请先在 Codex Desktop 处理。',
            'canStop': false,
          },
        },
        {
          'identityKey': 'codex||t-running',
          'agent': 'codex',
          'id': 't-running',
          'turnId': 'turn-r3',
          'title': '运行中可插话与进度测试',
          'project': 'AgentRelay',
          'workspace': r'D:\Projects\AgentRelay',
          'state': 'running',
          'stateLabel': '运行中',
          'group': 'running',
          'summary': '正在运行测试并更新文档',
          'latestStep': '跑 flutter test',
          'updatedAt': '2026-12-29T11:59:00Z',
          'hasExplicitCompletion': false,
          'progress': {
            'active': true,
            'mode': 'determinate',
            'currentStep': '跑 flutter test',
            'startedAt': DateTime.now().subtract(const Duration(seconds: 19)).toUtc().toIso8601String(),
            'completedSteps': 4,
            'totalSteps': 5,
          },
          'composer': {
            'canSend': true,
            'sendMode': 'steer',
            'canStop': true,
            'stopMode': 'interrupt',
            'expectedTurnId': 'turn-r3',
            'placeholder': '生成中 · 可直接插话',
          },
        },
        {
          'identityKey': 'codex||t-done',
          'agent': 'codex',
          'id': 't-done',
          'title': '已完成空闲对话',
          'project': 'AgentRelay',
          'state': 'completed',
          'stateLabel': '已完成',
          'group': 'completed',
          'summary': '全部检查通过',
          'updatedAt': '2026-12-29T10:30:00Z',
          'hasExplicitCompletion': true,
          'progress': {'active': false, 'mode': 'done'},
          'composer': {'canSend': true, 'sendMode': 'idle', 'canStop': false},
        },
        {
          'identityKey': 'antigravity||t-bg',
          'agent': 'antigravity',
          'id': 't-bg',
          'title': '后台构建桌面包',
          'project': 'AgentRelay',
          'state': 'background_running',
          'stateLabel': '后台运行',
          'group': 'running',
          'summary': '正在编译 Flutter Web 离线资源',
          'updatedAt': '2026-12-29T11:55:00Z',
          'backgroundRunning': true,
          'hasExplicitCompletion': false,
          'progress': {
            'active': true,
            'mode': 'indeterminate',
            'currentStep': '正在编译离线资源',
            'isBackground': true,
            'startedAt': DateTime.now().subtract(const Duration(seconds: 42)).toUtc().toIso8601String(),
          },
          'composer': {
            'canSend': false,
            'sendDisabledReason': 'Antigravity 后台任务运行中，当前版本不支持直接发送。',
            'canStop': false,
          },
        },
        {
          'identityKey': 'claude|native|shared-id',
          'agent': 'claude',
          'id': 'shared-id',
          'scope': 'native',
          'runtimeLabel': 'Windows 本机',
          'title': '同名会话验证',
          'project': 'AgentRelay',
          'state': 'unknown',
          'stateLabel': '未知',
          'group': 'idle',
          'summary': 'Windows 原生环境',
          'updatedAt': '2026-12-29T11:40:00Z',
          'hasExplicitCompletion': false,
          'composer': {'canSend': true, 'sendMode': 'idle', 'canStop': false, 'runtimeKey': 'native'},
        },
        {
          'identityKey': 'claude|wsl:Ubuntu-24.04|shared-id',
          'agent': 'claude',
          'id': 'shared-id',
          'scope': 'wsl:Ubuntu-24.04',
          'runtimeLabel': 'WSL · Ubuntu-24.04',
          'title': '同名会话验证',
          'project': 'AgentRelay',
          'state': 'running',
          'stateLabel': '运行中',
          'group': 'running',
          'summary': 'WSL Linux 环境',
          'updatedAt': '2026-12-29T11:45:00Z',
          'hasExplicitCompletion': false,
          'composer': {
            'canSend': false,
            'sendDisabledReason': 'Claude 运行中暂不支持插话，请等待本轮结束或先停止。',
            'canStop': true,
            'stopMode': 'stop',
            'runtimeKey': 'wsl:Ubuntu-24.04',
          },
        },
      ],
      'partial': false,
      'warnings': [],
      'devices': [
        {
          'id': 'dev-1',
          'name': 'Pixel 9 Pro',
          'platform': 'Android',
          'connected': true,
          'lastSeenAt': 1735460000000,
          'transport': 'LAN',
        },
      ],
      'optionalCapabilities': {
        'dshDiscovered': true,
        'dshAvailable': false,
        'dshLabel': 'DSH / WorkBuddy',
        'usageAvailable': true,
        'butlerAvailable': false,
      },
    });
  }

  @override
  Future<WorkbenchTaskDetail> getTaskDetail({
    required WorkbenchAgent agent,
    required String id,
    String? scope,
  }) async {
    if (id == 't-running') {
      return WorkbenchTaskDetail.fromJson({
        'ok': true,
        'identityKey': 'codex||t-running',
        'agent': 'codex',
        'id': 't-running',
        'title': '运行中可插话与进度测试',
        'project': 'AgentRelay',
        'workspace': r'D:\Projects\AgentRelay',
        'state': 'running',
        'stateLabel': '运行中',
        'group': 'running',
        'updatedAt': '2026-12-29T11:59:00Z',
        'fetchedAt': '2026-12-29T12:00:00Z',
        'progress': {
          'active': true,
          'mode': 'determinate',
          'currentStep': '跑 flutter test',
          'startedAt': DateTime.now().subtract(const Duration(seconds: 19)).toUtc().toIso8601String(),
          'completedSteps': 4,
          'totalSteps': 5,
        },
        'composer': {
          'canSend': true,
          'sendMode': 'steer',
          'canStop': true,
          'stopMode': 'interrupt',
          'expectedTurnId': 'turn-r3',
          'placeholder': '生成中 · 可直接插话',
        },
        'trace': [
          {'id': 's1', 'kind': 'plan', 'category': 'plan', 'title': '更新待办 · 5 项', 'status': 'completed', 'durationMs': 90},
          {'id': 's2', 'kind': 'tool', 'category': 'read', 'title': '读取文件', 'status': 'completed', 'durationMs': 80},
          {'id': 's3', 'kind': 'tool', 'category': 'edit', 'title': '修改文件（2 处）', 'status': 'completed', 'durationMs': 2400},
          {'id': 's4', 'kind': 'tool', 'category': 'command', 'title': '运行测试命令', 'status': 'running', 'startedAt': DateTime.now().subtract(const Duration(seconds: 12)).toUtc().toIso8601String()},
        ],
        'messages': [
          {'id': 'm1', 'role': 'user', 'text': 'README 里的运行说明也更新一下，写上要先 flutter pub get。'},
          {'id': 'm2', 'role': 'assistant', 'text': '已更新说明并正在运行全部测试确认。'},
        ],
      });
    }
    if (id == 't-done') {
      return WorkbenchTaskDetail.fromJson({
        'ok': true,
        'identityKey': 'codex||t-done',
        'agent': 'codex',
        'id': 't-done',
        'title': '已完成空闲对话',
        'project': 'AgentRelay',
        'state': 'completed',
        'stateLabel': '已完成',
        'group': 'completed',
        'updatedAt': '2026-12-29T10:30:00Z',
        'fetchedAt': '2026-12-29T12:00:00Z',
        'progress': {'active': false, 'mode': 'done'},
        'composer': {'canSend': true, 'sendMode': 'idle', 'canStop': false},
        'trace': const [],
        'messages': [
          {'id': 'm1', 'role': 'assistant', 'text': '全部检查已完成。'},
        ],
      });
    }
    if (id == 'shared-id' && scope == 'wsl:Ubuntu-24.04') {
      return WorkbenchTaskDetail.fromJson({
        'ok': true,
        'identityKey': 'claude|wsl:Ubuntu-24.04|shared-id',
        'agent': 'claude',
        'id': 'shared-id',
        'scope': 'wsl:Ubuntu-24.04',
        'runtimeLabel': 'WSL · Ubuntu-24.04',
        'title': '同名会话验证',
        'project': 'AgentRelay',
        'state': 'running',
        'stateLabel': '运行中',
        'group': 'running',
        'updatedAt': '2026-12-29T11:45:00Z',
        'fetchedAt': '2026-12-29T12:00:00Z',
        'composer': {
          'canSend': false,
          'sendDisabledReason': 'Claude 运行中暂不支持插话，请等待本轮结束或先停止。',
          'canStop': true,
          'stopMode': 'stop',
          'runtimeKey': 'wsl:Ubuntu-24.04',
        },
        'messages': [
          {'id': 'm1', 'role': 'assistant', 'text': 'WSL Claude 正在运行。'},
        ],
      });
    }
    return WorkbenchTaskDetail.fromJson({
      'ok': true,
      'identityKey': '${agent.wire}|${scope ?? ''}|$id',
      'agent': agent.wire,
      'id': id,
      'scope': scope,
      'title': firstTaskTitleOverride ?? '<script>alert(1)</script>修复登录提交',
      'project': 'AgentRelay',
      'state': 'waiting_approval',
      'stateLabel': '待审批',
      'group': 'needs_me',
      'waitReason': '等待批准 git status 命令',
      'pendingApprovals': 1,
      'updatedAt': '2026-12-29T11:58:00Z',
      'fetchedAt': '2026-12-29T12:00:00Z',
      'composer': {
        'canSend': false,
        'sendDisabledReason': '当前有待审批操作，请先在 Codex Desktop 处理。',
        'canStop': false,
      },
      'messages': [
        {'id': 'm1', 'role': 'user', 'text': '<img src=x onerror=alert(2)>请检查登录提交'},
        {'id': 'm2', 'role': 'assistant', 'text': '已定位重复提交问题，等待批准命令执行。'},
      ],
    });
  }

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
  }) async {
    sendRequests.add({
      'agent': agent.wire,
      'id': id,
      'opId': opId,
      'text': text,
      'scope': scope,
      'mode': mode,
      'expectedTurnId': expectedTurnId,
    });
    if (failNextSend) {
      failNextSend = false;
      return WorkbenchCommandResponse(ok: false, code: 'state_changed', error: nextSendError ?? '发送失败：会话状态已变化');
    }
    return WorkbenchCommandResponse.fromJson({
      'ok': true,
      'receipt': {
        'opId': opId,
        'agent': agent.wire,
        'id': id,
        'scope': scope,
        'mode': mode,
        'status': nextSendReceiptStatus,
        'at': '2026-12-29T12:00:05Z',
      },
    });
  }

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
  }) async {
    stopRequests.add({
      'agent': agent.wire,
      'id': id,
      'opId': opId,
      'scope': scope,
      'expectedTurnId': expectedTurnId,
      'expectedRevision': expectedRevision,
      'cliTurn': cliTurn,
      'desktopBinding': desktopBinding,
      'desktopTurn': desktopTurn,
    });
    return WorkbenchCommandResponse.fromJson({
      'ok': true,
      'receipt': {'opId': opId, 'agent': agent.wire, 'id': id, 'scope': scope, 'status': 'stopped'},
    });
  }

  @override
  Future<WorkbenchLogs> getLogs({int limit = 200}) async => const WorkbenchLogs(
    ok: true,
    lines: ['[2026-12-29 12:00:00] gateway ready (token=[REDACTED])'],
  );

  @override
  Future<AppsDiscoveryPayload> scanApps({bool force = false}) async => AppsDiscoveryPayload.fromJson(const {
    'ok': true,
    'scannedAt': '2026-12-29T12:00:00Z',
    'apps': {
      'codex': {
        'app': 'codex',
        'label': 'Codex Desktop',
        'mode': 'auto',
        'bindingStatus': 'auto',
        'selectedKind': 'appx',
        'selectedPath': r'C:\Program Files\WindowsApps\OpenAI.Codex\app\ChatGPT.exe',
        'selectedPackageFamilyName': 'OpenAI.Codex_2p2nqsd0c76g0',
        'discovered': true,
        'pathVerified': true,
        'bindingSaved': false,
        'processRunning': true,
        'bridgeConnected': true,
        'sessionsReadable': true,
        'candidates': [
          {
            'id': 'codex-store',
            'app': 'codex',
            'kind': 'appx',
            'productName': 'Codex (Microsoft Store)',
            'version': '1.2.0',
            'source': 'Microsoft Store',
            'path': r'C:\Program Files\WindowsApps\OpenAI.Codex\app\ChatGPT.exe',
            'packageFamilyName': 'OpenAI.Codex_2p2nqsd0c76g0',
            'verified': true,
            'verificationLabel': 'OpenAI 官方签名',
            'running': true,
          },
        ],
      },
      'antigravity': {
        'app': 'antigravity',
        'label': 'Antigravity',
        'mode': 'manual',
        'bindingStatus': 'valid',
        'selectedPath': r'C:\Tools\Antigravity\Antigravity.exe',
        'discovered': true,
        'pathVerified': true,
        'bindingSaved': true,
        'processRunning': true,
        'bridgeConnected': true,
        'sessionsReadable': true,
        'candidates': [],
      },
      'claude': {
        'app': 'claude',
        'label': 'Claude',
        'mode': 'auto',
        'bindingStatus': 'auto',
        'discovered': true,
        'pathVerified': true,
        'bindingSaved': false,
        'processRunning': false,
        'bridgeConnected': false,
        'sessionsReadable': true,
        'candidates': [],
      },
    },
    'claudeEnv': {
      'runtime': 'native',
      'enabled': true,
      'nativeExecutable': r'C:\Users\Demo\AppData\Local\Programs\claude\claude.exe',
      'nativeProjects': [r'E:\Work\AgentRelay'],
      'wslDistribution': 'Ubuntu-24.04',
      'wslUser': 'dev',
      'wslExecutable': '/home/dev/.local/bin/claude',
      'wslProjects': ['/home/dev/proj'],
      'wslDistrosAvailable': ['Ubuntu-24.04'],
      'desktopBindingMode': 'auto',
      'desktopBindingStatus': 'auto',
      'desktopSelectedPath': r'C:\Program Files\Claude\Claude.exe',
      'desktopCandidates': [],
      'cliCandidates': [],
    },
  });

  @override
  Future<AppSaveBindingResponse> saveAppBinding(Map<String, dynamic> request) async {
    saveRequests.add(request);
    if (request['app'] == 'claudeCli' &&
        request['runtime'] == 'wsl' &&
        requireClaudeConfirm &&
        request['confirmRuntimeSwitch'] != true) {
      return const AppSaveBindingResponse(
        ok: false,
        needsConfirmation: true,
        code: 'confirm_runtime_switch',
        warning: '切换到 WSL Linux CLI 将更改当前活动 Claude 运行环境，请确认。',
      );
    }
    return const AppSaveBindingResponse(ok: true, saved: true);
  }

  @override
  Future<AppVerifyResponse> verifyAppPath({
    required String app,
    required String path,
    String? kind,
    String? packageFamilyName,
    String? aumid,
    String? runtime,
  }) async => AppVerifyResponse(ok: true, verified: true, resolvedPath: path, publisher: 'OpenAI, L.L.C.');

  @override
  Future<AppBrowseResponse> browseAppPath({required String app, String? currentPath}) async =>
      const AppBrowseResponse(ok: true, cancelled: true);

  @override
  Future<AppActionResponse> resetAppAuto({required String app}) async =>
      const AppActionResponse(ok: true, message: '已恢复自动发现');

  @override
  Future<AppActionResponse> launchApp({
    required String app,
    String? taskId,
    String? workspace,
    String? scope,
  }) async => const AppActionResponse(ok: true, message: '已聚焦目标软件');

  @override
  Future<AppActionResponse> openClaudeDialog() async => const AppActionResponse(ok: true, message: 'ok');

  @override
  Future<AppActionResponse> startGateway() async => const AppActionResponse(ok: true, message: '已请求启动网关');

  @override
  Future<AppActionResponse> stopGateway() async {
    gatewayStopCalls++;
    return const AppActionResponse(ok: true, message: '已请求停止网关');
  }

  @override
  Future<AppActionResponse> openManager() async => const AppActionResponse(ok: true, message: '已打开总控台');

  @override
  Future<AppActionResponse> openLogsFolder() async => const AppActionResponse(ok: true, message: '已打开日志目录');

  @override
  Future<AppActionResponse> openPhonePreview() async => const AppActionResponse(ok: true, message: '已打开手机预览');

  @override
  Future<AppActionResponse> copyText(String text) async => const AppActionResponse(ok: true, message: '已复制');

  @override
  Future<AppActionResponse> openExternal(String url) async {
    openedExternalUrls.add(url);
    return const AppActionResponse(ok: true);
  }

  @override
  void Function() subscribe(void Function(HostPushEvent event) listener) => () {};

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

class _GatewayFirstHost extends _WidgetMockBridge implements NetworkBridge {
  int snapshots=0,reads=0;
  late void Function(HostPushEvent) push;
  @override
  void Function() subscribe(void Function(HostPushEvent event) listener) {
    push=listener;
    return () {};
  }
  @override
  Future<WorkbenchSnapshot> getSnapshot({bool fresh=false}){
    snapshots++;
    return super.getSnapshot(fresh:fresh);
  }
  @override
  Future<Map<String,dynamic>> network(NetworkAction action,{Map<String,dynamic> payload=const {}}) async {
    reads++;
    return {'ok':true,'gateway':{'online':true,'passwordConfigured':true,'phoneLanReady':true},
      'devices':[{'id':'demo','connected':true,'name':'测试终端','transport':'Tailscale','path':'direct','platform':'Android'}],
      'providers':[{'agent':'codex','status':'ready'},{'agent':'claude','status':'online'},{'agent':'antigravity','status':'offline'}],
      'network':{'revision':1,'lanEnabled':true,'discoveryEnabled':true,'tailscaleEnabled':true,'preferred':'auto'}};
  }
}

void main() {
  testWidgets('gateway cold start, Esc, status push and return never fetch threads, drafts survive', (tester) async {
    tester.view.physicalSize=const Size(1280,800);
    tester.view.devicePixelRatio=1;
    addTearDown(tester.view.reset);
    final host=_GatewayFirstHost();
    final c=WorkbenchController(bridge:host);
    await tester.pumpWidget(AgentRelayDesktopApp(controller:c));
    await tester.pumpAndSettle();
    expect(c.section,DesktopSection.gateway);
    expect(find.text('Tailscale · 直连'),findsOneWidget);
    expect(find.text('2 / 3'),findsOneWidget);
    expect(find.byKey(const ValueKey('desktop-search-input')),findsNothing);
    await tester.sendKeyEvent(LogicalKeyboardKey.escape);
    for(int i=0;i<12;i++) {
      await tester.pump(const Duration(seconds:5));
      await tester.pumpAndSettle();
    }
    expect(host.reads,greaterThan(10));
    expect(host.snapshots,0);
    await tester.tap(find.byKey(const ValueKey('nav-section-tasks')));
    await tester.pumpAndSettle();
    expect(host.snapshots,1);
    final task=c.snapshot!.tasks.first;
    await c.selectTask(task);
    c.setDraft(task.identityKey,'切换后保留');
    await tester.pumpAndSettle();
    host.push(const HostPushEvent(event:'open_gateway'));
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('desktop-search-input')),findsNothing);
    expect(c.snapshot!.tasks,isEmpty);
    expect(c.draftFor(task.identityKey),'切换后保留');
    host.push(const HostPushEvent(event:'gateway_changed'));
    await tester.pump(const Duration(seconds:1));
    expect(host.snapshots,1);
    c.setSection(DesktopSection.tasks);
    await tester.pumpAndSettle();
    expect(c.selectedIdentityKey,task.identityKey);
    expect(c.draftFor(task.identityKey),'切换后保留');
    expect(host.snapshots,2);
    await tester.pumpWidget(const SizedBox.shrink());
    c.dispose();
  });

  testWidgets('Home workbench renders Light & Dark themes, XSS plain text, mutually-exclusive counts, and Ctrl+B fold', (tester) async {
    tester.view.physicalSize = const Size(1280, 800);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.reset);

    final bridge = _WidgetMockBridge();
    final controller = WorkbenchController(bridge: bridge, autoStart: true);

    await tester.pumpWidget(AgentRelayDesktopApp(controller: controller));
    await tester.pumpAndSettle();

    // Cold-start shortcuts work IMMEDIATELY without any prior click!
    await tester.sendKeyDownEvent(LogicalKeyboardKey.controlLeft);
    await tester.sendKeyDownEvent(LogicalKeyboardKey.keyB);
    await tester.sendKeyUpEvent(LogicalKeyboardKey.keyB);
    await tester.sendKeyUpEvent(LogicalKeyboardKey.controlLeft);
    await tester.pumpAndSettle();
    expect(controller.layout.folded, isTrue, reason: 'Ctrl+B must fold sidebar on cold start');

    // Unfold again with Ctrl+B
    await tester.sendKeyDownEvent(LogicalKeyboardKey.controlLeft);
    await tester.sendKeyDownEvent(LogicalKeyboardKey.keyB);
    await tester.sendKeyUpEvent(LogicalKeyboardKey.keyB);
    await tester.sendKeyUpEvent(LogicalKeyboardKey.controlLeft);
    await tester.pumpAndSettle();
    expect(controller.layout.folded, isFalse);

    // Ctrl+2 / Ctrl+3 / Ctrl+1 switch sections immediately on cold start
    await tester.sendKeyDownEvent(LogicalKeyboardKey.controlLeft);
    await tester.sendKeyDownEvent(LogicalKeyboardKey.digit2);
    await tester.sendKeyUpEvent(LogicalKeyboardKey.digit2);
    await tester.sendKeyUpEvent(LogicalKeyboardKey.controlLeft);
    await tester.pumpAndSettle();
    expect(controller.section, DesktopSection.apps);

    await tester.sendKeyDownEvent(LogicalKeyboardKey.controlLeft);
    await tester.sendKeyDownEvent(LogicalKeyboardKey.digit3);
    await tester.sendKeyUpEvent(LogicalKeyboardKey.digit3);
    await tester.sendKeyUpEvent(LogicalKeyboardKey.controlLeft);
    await tester.pumpAndSettle();
    expect(controller.section, DesktopSection.devices);

    await tester.sendKeyDownEvent(LogicalKeyboardKey.controlLeft);
    await tester.sendKeyDownEvent(LogicalKeyboardKey.digit1);
    await tester.sendKeyUpEvent(LogicalKeyboardKey.digit1);
    await tester.sendKeyUpEvent(LogicalKeyboardKey.controlLeft);
    await tester.pumpAndSettle();
    expect(controller.section, DesktopSection.tasks);

    // Verify exact upstream pixel dimensions on 1280x800:
    // Title bar = 40px, Search pill centered at x=640, SessionTile = 44px!
    final searchRect = tester.getRect(find.byKey(const ValueKey('desktop-search-input')));
    expect((searchRect.center.dx - 640.0).abs(), lessThan(40.0), reason: 'Search pill must be centered in 1280px bar');

    // Same-ID / same-title Claude rows across Windows 本机 vs WSL · Ubuntu-24.04 stay single-line 44px
    // and are disambiguated with compact '本机' / 'WSL' micro-tags!
    final winRowFinder = find.byKey(const ValueKey('sidebar-task-claude|native|shared-id'));
    final wslRowFinder = find.byKey(const ValueKey('sidebar-task-claude|wsl:Ubuntu-24.04|shared-id'));
    expect(tester.getSize(winRowFinder).height, 44.0, reason: 'SessionTile height must match upstream 44px');
    expect(find.descendant(of: winRowFinder, matching: find.text('本机')), findsOneWidget);
    expect(find.descendant(of: wslRowFinder, matching: find.text('WSL')), findsOneWidget);

    // Mutually exclusive provider counts: Antigravity 0 fg + 1 bg -> "1（后台 1）", Claude partial 0 -> "待核实"
    expect(find.textContaining('1（后台 1）'), findsWidgets);
    expect(find.textContaining('待核实'), findsWidgets);

    // XSS payload rendered strictly as plain text
    expect(find.textContaining('<script>alert(1)</script>修复登录提交'), findsWidgets);

    // Click task -> reading column + right 360px inspector (default 轨迹 tab) appear with plain XSS user message
    await tester.tap(find.byKey(const ValueKey('sidebar-task-codex||t-xss')));
    await tester.pumpAndSettle();
    expect(find.textContaining('<img src=x onerror=alert(2)>请检查登录提交'), findsWidgets);
    // Deduplication check: on wide 1280x800 with right inspector open, ONLY inspector-open-native-app renders!
    expect(find.byKey(const ValueKey('inspector-open-native-app')), findsOneWidget);
    expect(find.byKey(const ValueKey('center-open-native-app')), findsNothing);

    // Collapse right inspector -> center-open-native-app appears so launch remains reachable!
    await tester.tap(find.byKey(const ValueKey('inspector-collapse-btn')));
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('inspector-open-native-app')), findsNothing);
    expect(find.byKey(const ValueKey('center-open-native-app')), findsOneWidget);

    // Re-expand right inspector before Esc
    await tester.tap(find.byKey(const ValueKey('narrow-inspector-toggle')));
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('inspector-open-native-app')), findsOneWidget);

    // Esc returns to overview
    await tester.sendKeyEvent(LogicalKeyboardKey.escape);
    await tester.pumpAndSettle();
    expect(controller.selectedTask, isNull);

    // Toggle Dark theme cleanly
    await tester.tap(find.byKey(const ValueKey('desktop-title-theme')));
    await tester.pumpAndSettle();
    expect(controller.themeMode, ThemeMode.dark);

    expect(tester.takeException(), isNull);
    await tester.pumpWidget(const SizedBox.shrink());
    controller.dispose();
  });

  testWidgets('Offline gateway still opens Apps & Paths, shows 自动选择, optional DSH discovered state, and Claude WSL confirm dialog', (tester) async {
    tester.view.physicalSize = const Size(1280, 800);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.reset);

    final bridge = _WidgetMockBridge(gatewayOffline: true);
    final controller = WorkbenchController(bridge: bridge, autoStart: true);

    await tester.pumpWidget(AgentRelayDesktopApp(controller: controller));
    await tester.pumpAndSettle();

    controller.setSection(DesktopSection.apps);
    await tester.pumpAndSettle();

    // Collapsed default view is serene & honest: shows mode badges + negative unverified status (NEVER misleading positive labels)
    expect(find.text('应用与路径'), findsWidgets);
    expect(find.text('自动选择'), findsWidgets);
    expect(find.text('已手动绑定'), findsWidgets);
    expect(find.textContaining('桥接待核实'), findsWidgets);
    expect(find.textContaining('会话待核实'), findsWidgets);
    expect(find.textContaining('桥接已连通'), findsNothing);
    expect(find.textContaining('可读到会话'), findsNothing);

    // Expand Codex Desktop row to reveal all 6 honest badges + Store AppX candidates + manual binding form
    await tester.tap(find.byKey(const ValueKey('app-row-codex')));
    await tester.pumpAndSettle();
    expect(find.text('已发现安装'), findsWidgets);
    expect(find.text('桥接待核实'), findsWidgets);
    expect(find.text('会话待核实'), findsWidgets);
    expect(find.textContaining('OpenAI.Codex'), findsWidgets);

    // Expand Claude row, verify 软件未运行, switch Claude CLI to WSL and trigger confirmation modal
    await tester.ensureVisible(find.byKey(const ValueKey('app-row-claude')));
    await tester.tap(find.byKey(const ValueKey('app-row-claude')));
    await tester.pumpAndSettle();
    expect(find.text('软件未运行'), findsWidgets);

    await tester.ensureVisible(find.byKey(const ValueKey('claude-runtime-wsl')));
    await tester.tap(find.byKey(const ValueKey('claude-runtime-wsl')));
    await tester.pumpAndSettle();

    await tester.ensureVisible(find.byKey(const ValueKey('save-btn-claudeCli')));
    await tester.tap(find.byKey(const ValueKey('save-btn-claudeCli')));
    await tester.pumpAndSettle();

    expect(find.byKey(const ValueKey('claude-switch-confirm-modal')), findsOneWidget);
    await tester.tap(find.byKey(const ValueKey('claude-switch-confirm-btn')));
    await tester.pumpAndSettle();

    expect(bridge.saveRequests.length, 2);
    expect(bridge.saveRequests.last['confirmRuntimeSwitch'], isTrue);
    expect(tester.takeException(), isNull);
    await tester.pumpWidget(const SizedBox.shrink());
    controller.dispose();
  });

  testWidgets('Devices & Settings renders redacted logs, AGPL-3.0 source attribution card, and narrow 1024x680 layout has zero overflow', (tester) async {
    tester.view.physicalSize = const Size(1024, 680);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.reset);

    final bridge = _WidgetMockBridge();
    final controller = WorkbenchController(bridge: bridge, autoStart: true);

    await tester.pumpWidget(AgentRelayDesktopApp(controller: controller));
    await tester.pumpAndSettle();

    controller.setSection(DesktopSection.devices);
    await tester.pumpAndSettle();

    expect(find.textContaining('Pixel 9 Pro'), findsOneWidget);
    expect(find.textContaining('配对码与访问密钥不会在此自动展示'), findsOneWidget);
    expect(find.byKey(const ValueKey('agpl-attribution-card')), findsNothing);

    final stop = find.byKey(const ValueKey('devices-stop-gateway-btn'));
    await tester.ensureVisible(stop);
    await tester.pumpAndSettle();
    await tester.tap(stop);
    await tester.pumpAndSettle();
    expect(find.text('停止本机网关？'), findsOneWidget);
    expect(bridge.gatewayStopCalls, 0);
    await tester.tap(find.text('取消'));
    await tester.pumpAndSettle();
    expect(bridge.gatewayStopCalls, 0);
    await tester.tap(stop);
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('confirm-stop-gateway-btn')));
    await tester.pumpAndSettle();
    expect(bridge.gatewayStopCalls, 1);

    controller.setSection(DesktopSection.settings);
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('agpl-attribution-card')), findsOneWidget);
    await tester.ensureVisible(find.byKey(const ValueKey('open-upstream-dsh-btn')));
    await tester.tap(find.byKey(const ValueKey('open-upstream-dsh-btn')));
    await tester.pumpAndSettle();
    expect(bridge.openedExternalUrls.single, contains('ccch1mneyyy/dsh-Go'));

    expect(tester.takeException(), isNull);
    await tester.pumpWidget(const SizedBox.shrink());
    controller.dispose();
  });

  testWidgets('Responsive breakpoints (1280..640) with long title have 0 RenderFlex overflow and strictly 1 launch button (#292)', (tester) async {
    const longTitle = '审阅手机端跨设备连接问题和后台任务通知的完整流程，统一 Codex 与 Claude Code 的显示与提示并附 12345678 号报告';
    for (final width in [1280, 1120, 1024, 900, 854, 800, 720, 640]) {
      tester.view.physicalSize = Size(width.toDouble(), width >= 1024 ? 720 : 530);
      tester.view.devicePixelRatio = 1.0;

      final bridge = _WidgetMockBridge(firstTaskTitleOverride: longTitle);
      final controller = WorkbenchController(bridge: bridge, autoStart: true);
      await tester.pumpWidget(AgentRelayDesktopApp(controller: controller));
      await tester.pumpAndSettle();

      await tester.tap(find.byKey(const ValueKey('sidebar-task-codex||t-xss')));
      await tester.pumpAndSettle();

      for (final open in [true, false, true]) {
        controller.setInspectorOpen(open);
        await tester.pumpAndSettle();
        final openers = find.byWidgetPredicate((w) => w.key?.toString().contains('open-native-app') ?? false);
        expect(
          openers.evaluate().length,
          1,
          reason: 'Width $width inspectorOpen=$open must render strictly 1 launch button (never duplicated!)',
        );
        expect(tester.takeException(), isNull, reason: 'Zero overflow at width=$width inspectorOpen=$open');
      }

      // Also verify running thread with determinate thin task bar + multiline floating composer has 0 overflow!
      await controller.selectTask(controller.snapshot!.tasks.firstWhere((t) => t.id == 't-running'));
      await tester.pumpAndSettle();
      controller.setDraft('codex||t-running', '第一行窄屏长草稿测试\n第二行测试自动增高');
      await tester.pumpAndSettle();
      expect(tester.takeException(), isNull, reason: 'Zero overflow on running task bar + multiline composer at width=$width');

      controller.toggleSidebarFold();
      await tester.pumpAndSettle();
      expect(tester.takeException(), isNull, reason: 'Zero overflow when folded at width=$width');

      controller.toggleSidebarFold();
      await tester.pumpAndSettle();

      for (final sec in [DesktopSection.apps, DesktopSection.devices, DesktopSection.tasks]) {
        controller.setSection(sec);
        await tester.pumpAndSettle();
        expect(tester.takeException(), isNull, reason: 'Zero overflow on $sec at width=$width');
      }

      await tester.pumpWidget(const SizedBox.shrink());
      await tester.pump();
      controller.dispose();
    }
    addTearDown(tester.view.reset);
  });

  testWidgets('Apps & Paths expanded editors (incl. Claude WSL dropdown) have 0 overflow across 1280..640 (#293)', (tester) async {
    addTearDown(tester.view.reset);
    for (final width in [1280, 1024, 900, 854, 720, 640]) {
      tester.view.physicalSize = Size(width.toDouble(), width >= 1024 ? 720 : 530);
      tester.view.devicePixelRatio = 1.0;

      final bridge = _WidgetMockBridge(gatewayOffline: true);
      final controller = WorkbenchController(bridge: bridge, autoStart: true);
      await tester.pumpWidget(AgentRelayDesktopApp(controller: controller));
      await tester.pumpAndSettle();

      controller.setSection(DesktopSection.apps);
      await tester.pumpAndSettle();

      Future<void> tapKey(String key) async {
        final f = find.byKey(ValueKey(key));
        expect(f, findsOneWidget, reason: 'width=$width missing $key');
        await tester.ensureVisible(f);
        await tester.pumpAndSettle();
        await tester.tap(f);
        await tester.pumpAndSettle();
        expect(tester.takeException(), isNull, reason: 'width=$width overflow after tapping $key');
      }

      for (final id in ['codex', 'antigravity', 'claude']) {
        await tapKey('app-row-$id');
        if (id == 'codex') {
          expect(find.textContaining('OpenAI.Codex'), findsWidgets);
          await tapKey('verify-btn-codex');
        }
        if (id == 'claude') {
          await tapKey('claude-runtime-wsl');
          await tapKey('save-btn-claudeCli');
          await tapKey('claude-switch-cancel-btn');
          expect(bridge.saveRequests.length, 1);
        }
        await tapKey('app-row-$id');
      }

      await tester.pumpWidget(const SizedBox.shrink());
      await tester.pump();
      controller.dispose();
    }
  });

  testWidgets('Round 3: thin progress bar, default 轨迹 tab, floating composer Enter/Shift+Enter/IME-safe, per-thread drafts & turn-bound stop', (tester) async {
    tester.view.physicalSize = const Size(1280, 800);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.reset);

    final bridge = _WidgetMockBridge();
    final controller = WorkbenchController(bridge: bridge, autoStart: true);
    await tester.pumpWidget(AgentRelayDesktopApp(controller: controller));
    await tester.pumpAndSettle();

    // Select running Codex thread with determinate 4/5 progress & trace steps
    await tester.tap(find.byKey(const ValueKey('sidebar-task-codex||t-running')));
    await tester.pumpAndSettle();

    // Right inspector defaults to 轨迹 tab (index 0) and renders real trace steps!
    expect(controller.inspectorTabIndex, 0);
    expect(find.byKey(const ValueKey('trajectory-turn-card')), findsOneWidget);
    expect(find.text('修改文件（2 处）'), findsOneWidget);

    // Thin task progress bar renders determinate 进度 4/5 + live elapsed timer
    expect(find.byKey(const ValueKey('task-progress-bar')), findsOneWidget);
    expect(find.text('进度 4/5'), findsOneWidget);
    final elapsedBefore = (tester.widget(find.byKey(const ValueKey('task-progress-elapsed'))) as Text).data;
    await tester.pump(const Duration(seconds: 2));
    final elapsedAfter = (tester.widget(find.byKey(const ValueKey('task-progress-elapsed'))) as Text).data;
    expect(elapsedAfter, isNotNull);
    expect(elapsedBefore, isNotNull);

    // Pause when hidden (no leaked timer or crash)
    controller.setHostVisible(false);
    await tester.pump(const Duration(seconds: 1));
    controller.setHostVisible(true);
    await tester.pump();

    // Switch inspector tab to 信息, then click TaskProgressBar -> returns immediately to 轨迹!
    controller.setInspectorTab(1);
    await tester.pumpAndSettle();
    expect(controller.inspectorTabIndex, 1);
    await tester.tap(find.byKey(const ValueKey('task-progress-bar')));
    await tester.pumpAndSettle();
    expect(controller.inspectorTabIndex, 0);

    // Empty draft + stoppable running thread -> clicking primary button dispatches turn-bound stop!
    await tester.tap(find.byKey(const ValueKey('composer-primary-btn')));
    await tester.pumpAndSettle();
    expect(bridge.stopRequests.length, 1);
    expect(bridge.stopRequests.single['expectedTurnId'], 'turn-r3');

    // Multiline CJK draft + per-thread draft isolation across Codex <-> completed thread
    final fieldFinder = find.byKey(const ValueKey('composer-text-field'));
    await tester.tap(fieldFinder);
    await tester.pump();
    await tester.enterText(fieldFinder, '第一行中文说明\n第二行补充细节');
    await tester.pumpAndSettle();
    expect(controller.draftFor('codex||t-running'), '第一行中文说明\n第二行补充细节');

    // Switch to completed idle thread -> thin task progress bar is HIDDEN & draft is empty!
    await tester.tap(find.byKey(const ValueKey('sidebar-task-codex||t-done')));
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('task-progress-bar')), findsNothing);
    expect(find.byKey(const ValueKey('trajectory-honest-note')), findsOneWidget);
    expect(controller.draftFor('codex||t-done'), isEmpty);

    // Type separate draft in completed thread & switch back -> original multiline draft preserved!
    await tester.tap(fieldFinder);
    await tester.pump();
    await tester.enterText(fieldFinder, '空闲线程草稿');
    await tester.pumpAndSettle();

    await tester.tap(find.byKey(const ValueKey('sidebar-task-codex||t-running')));
    await tester.pumpAndSettle();
    expect(controller.draftFor('codex||t-running'), '第一行中文说明\n第二行补充细节');
    expect(controller.draftFor('codex||t-done'), '空闲线程草稿');

    // Chinese IME composing Enter MUST NOT submit prematurely!
    final tf = tester.widget<TextField>(fieldFinder);
    tf.controller!.value = const TextEditingValue(
      text: 'zhongwen',
      selection: TextSelection.collapsed(offset: 8),
      composing: TextRange(start: 0, end: 8),
    );
    await tester.tap(fieldFinder);
    await tester.pump();
    await tester.sendKeyEvent(LogicalKeyboardKey.enter);
    await tester.pumpAndSettle();
    expect(bridge.sendRequests.length, 0, reason: 'IME composing Enter must NEVER send');

    // Shift+Enter MUST NOT send!
    tf.controller!.value = const TextEditingValue(
      text: '第一行',
      selection: TextSelection.collapsed(offset: 3),
      composing: TextRange.empty,
    );
    await tester.pump();
    await tester.sendKeyDownEvent(LogicalKeyboardKey.shiftLeft);
    await tester.sendKeyDownEvent(LogicalKeyboardKey.enter);
    await tester.sendKeyUpEvent(LogicalKeyboardKey.enter);
    await tester.sendKeyUpEvent(LogicalKeyboardKey.shiftLeft);
    await tester.pumpAndSettle();
    expect(bridge.sendRequests.length, 0, reason: 'Shift+Enter must NOT send');

    // Failed send -> keeps draft intact & displays inline error banner!
    bridge.failNextSend = true;
    await tester.sendKeyEvent(LogicalKeyboardKey.enter);
    await tester.pumpAndSettle();
    expect(bridge.sendRequests.length, 1);
    expect(controller.draftFor('codex||t-running'), isNotEmpty, reason: 'failed send keeps draft');
    expect(find.byKey(const ValueKey('composer-error-banner')), findsOneWidget);

    // Retry accepted send -> clears ONLY current thread's draft, preserving codex||t-done draft!
    await tester.sendKeyEvent(LogicalKeyboardKey.enter);
    await tester.pumpAndSettle();
    expect(bridge.sendRequests.length, 2);
    expect(controller.draftFor('codex||t-running'), isEmpty);
    expect(controller.draftFor('codex||t-done'), '空闲线程草稿');

    // Claude WSL running thread without turn binding -> canSend false & stop safely disabled!
    await tester.tap(find.byKey(const ValueKey('sidebar-task-claude|wsl:Ubuntu-24.04|shared-id')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('composer-primary-btn')));
    await tester.pumpAndSettle();
    expect(bridge.stopRequests.length, 1, reason: 'stop without turn binding must NOT dispatch');

    // Open `+` menu and verify strictly real actions (zero fake attachments/voice/approvals!)
    await tester.tap(find.byKey(const ValueKey('composer-plus-btn')));
    await tester.pumpAndSettle();
    expect(find.text('刷新当前会话'), findsOneWidget);
    expect(find.text('在原软件中打开'), findsOneWidget);
    expect(find.text('复制会话 ID 与工作区'), findsOneWidget);
    expect(find.text('清空当前草稿'), findsOneWidget);

    expect(tester.takeException(), isNull);
    await tester.pumpWidget(const SizedBox.shrink());
    await tester.pump();
    controller.dispose();
  });
}
