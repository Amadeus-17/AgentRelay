import 'dart:async';

import 'package:flutter_test/flutter_test.dart';

import 'package:agentrelay_desktop_ui/bridge/workbench_bridge.dart';
import 'package:agentrelay_desktop_ui/models/workbench_models.dart';
import 'package:agentrelay_desktop_ui/state/workbench_controller.dart';
import 'package:agentrelay_desktop_ui/state/workbench_semantics.dart';
import 'package:agentrelay_desktop_ui/theme/accent.dart';
import 'package:agentrelay_desktop_ui/theme/palette.dart';

class _FakeBridge implements WorkbenchBridge {
  final List<Completer<WorkbenchTaskDetail>> detailQueue = [];
  int detailCalls = 0;
  int scanCalls = 0;
  int sendCalls = 0;
  int stopCalls = 0;
  Map<String, dynamic>? lastStopArgs;
  Future<WorkbenchCommandResponse> Function(Map<String, dynamic> args)? sendHandler;
  Future<WorkbenchCommandResponse> Function(Map<String, dynamic> args)? stopHandler;
  AppsDiscoveryPayload? nextDiscovery;
  WorkbenchSnapshot nextSnapshot = WorkbenchSnapshot.fromJson(const {
    'ok': true,
    'generatedAt': '2026-12-29T12:00:00Z',
    'gateway': {'online': true},
    'providers': [],
    'tasks': [],
    'partial': false,
    'warnings': [],
    'devices': [],
  });
  WorkbenchTaskDetail Function(WorkbenchAgent agent, String id, String? scope)? detailBuilder;

  @override
  String get mode => 'mock';

  @override
  bool get isDocumentHidden => false;

  @override
  Future<HostInfoPayload> getHostInfo() async => const HostInfoPayload(mode: 'webview2', uiEngine: 'flutter-dsh');

  @override
  Future<WorkbenchSnapshot> getSnapshot({bool fresh = false}) async => nextSnapshot;

  @override
  Future<WorkbenchTaskDetail> getTaskDetail({
    required WorkbenchAgent agent,
    required String id,
    String? scope,
  }) {
    detailCalls++;
    if (detailQueue.isNotEmpty) {
      return detailQueue.removeAt(0).future;
    }
    if (detailBuilder != null) {
      return Future.value(detailBuilder!(agent, id, scope));
    }
    return Future.value(
      WorkbenchTaskDetail.fromJson({
        'ok': true,
        'agent': agent.wire,
        'id': id,
        'title': id,
        'project': 'Demo',
        'state': 'running',
        'group': 'running',
        'fetchedAt': '2026-12-29T12:00:00Z',
        'messages': [
          {'id': 'm1', 'role': 'assistant', 'text': 'detail-$id-$detailCalls'},
        ],
      }),
    );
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
  }) {
    sendCalls++;
    final args = {
      'agent': agent.wire,
      'id': id,
      'opId': opId,
      'text': text,
      'scope': scope,
      'mode': mode,
      'expectedTurnId': expectedTurnId,
      'expectedRevision': expectedRevision,
      'cliTurn': cliTurn,
      'desktopBinding': desktopBinding,
      'desktopTurn': desktopTurn,
    };
    if (sendHandler != null) return sendHandler!(args);
    return Future.value(
      WorkbenchCommandResponse.fromJson({
        'ok': true,
        'receipt': {'opId': opId, 'agent': agent.wire, 'id': id, 'scope': scope, 'status': 'accepted'},
      }),
    );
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
  }) {
    stopCalls++;
    final args = {
      'agent': agent.wire,
      'id': id,
      'opId': opId,
      'scope': scope,
      'expectedTurnId': expectedTurnId,
      'expectedRevision': expectedRevision,
      'cliTurn': cliTurn,
      'desktopBinding': desktopBinding,
      'desktopTurn': desktopTurn,
    };
    lastStopArgs = args;
    if (stopHandler != null) return stopHandler!(args);
    return Future.value(
      WorkbenchCommandResponse.fromJson({
        'ok': true,
        'receipt': {'opId': opId, 'agent': agent.wire, 'id': id, 'scope': scope, 'status': 'stopped'},
      }),
    );
  }

  @override
  Future<AppsDiscoveryPayload> scanApps({bool force = false}) async {
    scanCalls++;
    return nextDiscovery ??
        AppsDiscoveryPayload.fromJson(const {
          'ok': true,
          'scannedAt': '2026-12-29T12:00:00Z',
          'apps': {
            'codex': {
              'app': 'codex',
              'mode': 'auto',
              'bindingStatus': 'auto',
              'discovered': true,
              'pathVerified': true,
              'bindingSaved': false,
              'processRunning': true,
              'bridgeConnected': false,
              'sessionsReadable': false,
            },
            'antigravity': {
              'app': 'antigravity',
              'mode': 'manual',
              'bindingStatus': 'valid',
              'discovered': true,
              'pathVerified': true,
              'bindingSaved': true,
              'processRunning': false,
              'multiInstanceNote': '检测到另一个 Antigravity 实例在运行，未归因到当前手动绑定路径。',
              'bridgeConnected': false,
              'sessionsReadable': false,
            },
            'claude': {
              'app': 'claude',
              'mode': 'manual',
              'bindingStatus': 'invalid',
              'discovered': true,
              'pathVerified': false,
              'bindingSaved': true,
              'processRunning': false,
              'bridgeConnected': false,
              'sessionsReadable': false,
            },
          },
        });
  }

  @override
  String readLocalSetting(String key) => '';

  @override
  void writeLocalSetting(String key, String value) {}

  @override
  void setStreamActive(bool active) {}

  @override
  void Function() subscribe(void Function(HostPushEvent event) listener) => () {};

  @override
  void dismissBootShell() {}

  @override
  void dispose() {}

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

void main() {
  group('AgentRelay data semantics', () {
    test('provider metrics sum mutually exclusive runningCount + backgroundCount and handle partial zero honestly', () {
      const pBgOnly = WorkbenchProviderSummary(
        agent: WorkbenchAgent.antigravity,
        label: 'Antigravity',
        status: 'online',
        statusLabel: '在线',
        runningCount: 0,
        backgroundCount: 1,
        needsMeCount: 0,
        completedCount: 0,
        failedCount: 0,
        totalLoaded: 3,
        partial: false,
      );
      final mBg = formatProviderMetrics(pBgOnly, gatewayOnline: true);
      expect(mBg.totalActive, 1);
      expect(mBg.runningText, '1');
      expect(mBg.runningSubText, '（后台 1）');

      const pPartialZero = WorkbenchProviderSummary(
        agent: WorkbenchAgent.codex,
        label: 'Codex',
        status: 'degraded',
        statusLabel: '部分同步',
        runningCount: 0,
        backgroundCount: 0,
        needsMeCount: 0,
        completedCount: 0,
        failedCount: 0,
        totalLoaded: 0,
        partial: true,
        partialReason: '桥接超时',
      );
      final mPartial = formatProviderMetrics(pPartialZero, gatewayOnline: true);
      expect(mPartial.needsMeText, '待核实');
      expect(mPartial.runningText, '待核实');
      expect(mPartial.loadedText, '部分同步');
      expect(mPartial.isUnverified, isTrue);
    });

    test('unknown is NEVER rewritten to 空闲 and genuine idle stays separate', () {
      expect(getStateDisplayMeta('unknown').label, '未知');
      expect(getStateDisplayMeta('unknown', fallbackLabel: '未知').label, '未知');
      expect(getStateDisplayMeta('idle').label, '空闲');
      expect(getStateDisplayMeta('unknown', fallbackLabel: '空闲').label, '空闲');
      expect(getStateDisplayMeta('waiting_approval').label, '待审批');
      expect(getStateDisplayMeta('waiting_question').label, '待回答');
      expect(getStateDisplayMeta('background_running').label, '后台运行');
      expect(getStateDisplayMeta('stale_unverified').label, '待核实');
    });

    test('completed requires hasExplicitCompletion == true', () {
      final unconfirmed = WorkbenchTaskItem.fromJson(const {
        'agent': 'codex',
        'id': 't1',
        'title': '未确认结束',
        'project': 'P1',
        'state': 'completed',
        'group': 'completed',
        'hasExplicitCompletion': false,
        'summary': 'done?',
      });
      expect(isExplicitlyCompleted(unconfirmed), isFalse);
      expect(resolveEffectiveTaskGroup(unconfirmed), WorkbenchTaskGroup.idle);

      final confirmed = WorkbenchTaskItem.fromJson(const {
        'agent': 'codex',
        'id': 't2',
        'title': '明确完成',
        'project': 'P1',
        'state': 'completed',
        'group': 'completed',
        'hasExplicitCompletion': true,
        'summary': 'done',
      });
      expect(isExplicitlyCompleted(confirmed), isTrue);
      expect(resolveEffectiveTaskGroup(confirmed), WorkbenchTaskGroup.completed);
    });

    test('deduplicated task copy never repeats identical waitReason', () {
      final copy = buildDeduplicatedTaskCopy(
        latestStep: '需要审批执行 git push',
        summary: '需要审批执行 git push',
        waitReason: '需要审批执行 git push',
        pendingApprovals: 1,
      );
      expect(copy.waitLine, '1 项待审批 · 需要审批执行 git push');
      expect(copy.preview, isEmpty);
    });

    test('gateway connections object/int and device epoch/ISO lastSeenAt normalize cleanly', () {
      final gwObj = WorkbenchGatewayInfo.fromJson(const {
        'online': true,
        'connections': {'total': 3, 'mobile': 2, 'web': 1, 'foreground': 1, 'providerRpc': true},
      });
      expect(gwObj.connections!.total, 3);
      expect(gwObj.connections!.formatSummary(0), '3（手机 2 / 网页 1）');

      final gwInt = WorkbenchGatewayInfo.fromJson(const {'online': true, 'connections': 2});
      expect(gwInt.connections!.formatSummary(0), '2');

      expect(parseFlexibleDateTime(1735460000000), isNotNull);
      expect(parseFlexibleDateTime('2026-12-29T12:00:00Z'), isNotNull);
    });

    test('binding status display shows 自动选择 instead of misleading error in healthy auto mode', () {
      final autoRec = AppBindingRecord.fromJson(
        const {'app': 'codex', 'mode': 'auto', 'bindingStatus': 'auto', 'discovered': true, 'pathVerified': true, 'bindingSaved': false},
        fallbackApp: 'codex',
        fallbackLabel: 'Codex Desktop',
      );
      expect(bindingStatusDisplay(autoRec).label, '自动选择');
      expect(bindingStatusDisplay(autoRec).kind, 'auto');

      final invalidRec = AppBindingRecord.fromJson(
        const {'app': 'codex', 'mode': 'manual', 'bindingStatus': 'invalid', 'bindingSaved': true},
        fallbackApp: 'codex',
        fallbackLabel: 'Codex Desktop',
      );
      expect(bindingStatusDisplay(invalidRec).label, '绑定已失效');
      expect(bindingStatusDisplay(invalidRec).kind, 'invalid');
    });

    test('OKLCH contrast ratios pass across all 6 upstream DSH Go presets', () {
      for (final preset in AppAccent.presets) {
        final light = DshPalette.lightScheme(preset);
        final dark = DshPalette.darkScheme(preset);
        expect(contrastRatio(light.onSurface, light.surface), greaterThan(10.0), reason: '${preset.id} light ink');
        expect(contrastRatio(dark.onSurface, dark.surface), greaterThan(9.0), reason: '${preset.id} dark ink');
        expect(contrastRatio(light.onPrimary, light.primary), greaterThanOrEqualTo(4.5), reason: '${preset.id} light primary');
        expect(contrastRatio(dark.onPrimary, dark.primary), greaterThanOrEqualTo(4.5), reason: '${preset.id} dark primary');
      }
    });
  });

  group('WorkbenchController selection & concurrency regressions (#273)', () {
    test('partial/offline provider disappearance keeps explicit unverified marker instead of wiping selection', () async {
      final bridge = _FakeBridge();
      bridge.nextSnapshot = WorkbenchSnapshot.fromJson(const {
        'ok': true,
        'gateway': {'online': true},
        'providers': [
          {'agent': 'codex', 'label': 'Codex', 'status': 'online', 'statusLabel': '在线', 'partial': false},
        ],
        'tasks': [
          {'agent': 'codex', 'id': 't1', 'identityKey': 'codex||t1', 'title': '任务一', 'project': 'P', 'state': 'running', 'group': 'running', 'summary': 'step1'},
        ],
      });
      final vm = WorkbenchController(bridge: bridge, autoStart: false);
      try {
        await vm.refreshSnapshot();
        await vm.selectTask(vm.snapshot!.tasks.first);
        expect(vm.selectedTaskUnverified, isFalse);

        // Provider goes degraded/partial and temporarily omits t1
        bridge.nextSnapshot = WorkbenchSnapshot.fromJson(const {
          'ok': true,
          'partial': true,
          'gateway': {'online': true},
          'providers': [
            {'agent': 'codex', 'label': 'Codex', 'status': 'degraded', 'statusLabel': '部分同步', 'partial': true},
          ],
          'tasks': [],
        });
        await vm.refreshSnapshot();
        expect(vm.selectedTaskUnverified, isTrue);
        expect(vm.selectedTask, isNotNull);
        expect(vm.taskDetail, isNotNull);
        expect(vm.selectedTaskUnverifiedReason, contains('待核实'));
      } finally {
        vm.dispose();
      }
    });

    test('silent detail refresh coalesces overlaps, never flashes null, and discards delayed stale response', () async {
      final bridge = _FakeBridge();
      final c1 = Completer<WorkbenchTaskDetail>();
      final c2 = Completer<WorkbenchTaskDetail>();
      final c3 = Completer<WorkbenchTaskDetail>();
      bridge.detailQueue.addAll([c1, c2, c3]);

      WorkbenchSnapshot snapWith(String ver) => WorkbenchSnapshot.fromJson({
        'ok': true,
        'gateway': {'online': true},
        'tasks': [
          {'agent': 'codex', 'id': 't1', 'identityKey': 'codex||t1', 'title': '任务一', 'project': 'P', 'state': 'running', 'group': 'running', 'runId': ver, 'summary': ver},
        ],
      });

      bridge.nextSnapshot = snapWith('v1');
      final vm = WorkbenchController(bridge: bridge, autoStart: false);
      bool sawNullAfterLoad = false;
      bool loadedOnce = false;
      vm.addListener(() {
        if (loadedOnce && vm.taskDetail == null) {
          sawNullAfterLoad = true;
        }
      });

      try {
        await vm.refreshSnapshot();
        final selFuture = vm.selectTask(vm.snapshot!.tasks.first);
        c1.complete(WorkbenchTaskDetail.fromJson({
          'ok': true,
          'agent': 'codex',
          'id': 't1',
          'title': '任务一',
          'project': 'P',
          'state': 'running',
          'group': 'running',
          'fetchedAt': '2026-12-29T12:00:00Z',
          'messages': [{'id': 'm1', 'role': 'assistant', 'text': 'v1'}],
        }));
        await selFuture;
        loadedOnce = true;
        expect(vm.taskDetail!.messages.last.text, 'v1');

        // Advance to v2 then immediately to v3 while v2 detail is still in flight
        bridge.nextSnapshot = snapWith('v2');
        await vm.refreshSnapshot();
        bridge.nextSnapshot = snapWith('v3');
        await vm.refreshSnapshot();

        // Only 2 detail calls so far (c1 completed, c2 in-flight, v3 queued/coalesced!)
        expect(bridge.detailCalls, 2);
        expect(sawNullAfterLoad, isFalse, reason: 'silent hot refresh must never flash taskDetail == null');

        // Complete c2, which should immediately dispatch queued c3
        c2.complete(WorkbenchTaskDetail.fromJson({
          'ok': true,
          'agent': 'codex',
          'id': 't1',
          'title': '任务一',
          'project': 'P',
          'state': 'running',
          'group': 'running',
          'fetchedAt': '2026-12-29T12:01:00Z',
          'messages': [{'id': 'm2', 'role': 'assistant', 'text': 'v2'}],
        }));
        await Future<void>.delayed(const Duration(milliseconds: 20));
        expect(bridge.detailCalls, 3);

        c3.complete(WorkbenchTaskDetail.fromJson({
          'ok': true,
          'agent': 'codex',
          'id': 't1',
          'title': '任务一',
          'project': 'P',
          'state': 'running',
          'group': 'running',
          'fetchedAt': '2026-12-29T12:02:00Z',
          'messages': [{'id': 'm3', 'role': 'assistant', 'text': 'v3'}],
        }));
        await Future<void>.delayed(const Duration(milliseconds: 20));
        expect(vm.taskDetail!.messages.last.text, 'v3');
        expect(sawNullAfterLoad, isFalse);
      } finally {
        vm.dispose();
      }
    });

    test('switching Task A -> Task B discards delayed response from Task A (D03)', () async {
      final bridge = _FakeBridge();
      final cA = Completer<WorkbenchTaskDetail>();
      final cB = Completer<WorkbenchTaskDetail>();
      bridge.detailQueue.addAll([cA, cB]);

      bridge.nextSnapshot = WorkbenchSnapshot.fromJson(const {
        'ok': true,
        'gateway': {'online': true},
        'tasks': [
          {'agent': 'codex', 'id': 'A', 'identityKey': 'codex||A', 'title': 'Task A', 'project': 'P', 'state': 'running', 'group': 'running', 'summary': 'A'},
          {'agent': 'claude', 'id': 'B', 'identityKey': 'claude||B', 'title': 'Task B', 'project': 'P', 'state': 'waiting_approval', 'group': 'needs_me', 'summary': 'B'},
        ],
      });

      final vm = WorkbenchController(bridge: bridge, autoStart: false);
      try {
        await vm.refreshSnapshot();
        final taskA = vm.snapshot!.tasks.firstWhere((t) => t.id == 'A');
        final taskB = vm.snapshot!.tasks.firstWhere((t) => t.id == 'B');

        final fA = vm.selectTask(taskA);
        final fB = vm.selectTask(taskB);

        // Task B finishes first, Task A finishes LATE!
        cB.complete(WorkbenchTaskDetail.fromJson(const {
          'ok': true,
          'agent': 'claude',
          'id': 'B',
          'title': 'Task B',
          'project': 'P',
          'state': 'waiting_approval',
          'group': 'needs_me',
          'fetchedAt': '2026-12-29T12:00:00Z',
          'messages': [{'id': 'mb', 'role': 'assistant', 'text': 'DETAIL_B'}],
        }));
        await fB;

        cA.complete(WorkbenchTaskDetail.fromJson(const {
          'ok': true,
          'agent': 'codex',
          'id': 'A',
          'title': 'Task A',
          'project': 'P',
          'state': 'running',
          'group': 'running',
          'fetchedAt': '2026-12-29T12:00:00Z',
          'messages': [{'id': 'ma', 'role': 'assistant', 'text': 'STALE_DETAIL_A'}],
        }));
        await fA;

        expect(vm.selectedTask?.id, 'B');
        expect(vm.taskDetail?.id, 'B');
        expect(vm.taskDetail?.messages.last.text, 'DETAIL_B');
      } finally {
        vm.dispose();
      }
    });

    test('scanApps before first refreshSnapshot reflects live provider status without 5s OS rescans and preserves manual attribution (#279)', () async {
      final bridge = _FakeBridge();
      bridge.nextSnapshot = WorkbenchSnapshot.fromJson(const {
        'ok': true,
        'gateway': {'online': true},
        'providers': [
          {'agent': 'codex', 'label': 'Codex', 'status': 'online', 'statusLabel': '在线', 'totalLoaded': 5, 'partial': false},
          {'agent': 'antigravity', 'label': 'Antigravity', 'status': 'online', 'statusLabel': '在线', 'totalLoaded': 2, 'partial': false},
          {'agent': 'claude', 'label': 'Claude', 'status': 'online', 'statusLabel': '在线', 'totalLoaded': 1, 'partial': false},
        ],
        'tasks': [],
      });

      final vm = WorkbenchController(bridge: bridge, autoStart: false);
      try {
        // scanApps finishes FIRST (initial bridgeConnected/sessionsReadable = false)
        await vm.scanApps();
        expect(bridge.scanCalls, 1);
        expect(vm.discovery!.codex.bridgeConnected, isFalse);
        expect(vm.discovery!.codex.sessionsReadable, isFalse);

        // First snapshot arrives -> auto Codex flips to true, while unrunning manual Antigravity
        // (with multiInstanceNote) & invalid manual Claude MUST stay false!
        await vm.refreshSnapshot();
        expect(vm.discovery!.codex.bridgeConnected, isTrue);
        expect(vm.discovery!.codex.sessionsReadable, isTrue);
        expect(vm.discovery!.antigravity.bridgeConnected, isFalse, reason: 'must not falsely attribute running bridge to unrunning manual path');
        expect(vm.discovery!.antigravity.sessionsReadable, isFalse);
        expect(vm.discovery!.claude.bridgeConnected, isFalse, reason: 'invalid manual binding must never flip to true');
        expect(vm.discovery!.claude.sessionsReadable, isFalse);

        // Repeated 5s refreshes MUST NOT re-invoke OS scanApps!
        await vm.refreshSnapshot();
        await vm.refreshSnapshot();
        expect(bridge.scanCalls, 1);

        // Gateway offline -> bridge/sessions become false; subsequent offline -> online edge triggers ONE single rescan!
        bridge.nextSnapshot = WorkbenchSnapshot.fromJson(const {
          'ok': true,
          'gateway': {'online': false},
          'providers': [],
          'tasks': [],
        });
        await vm.refreshSnapshot();
        expect(vm.discovery!.codex.bridgeConnected, isFalse);
        expect(bridge.scanCalls, 1);

        bridge.nextSnapshot = WorkbenchSnapshot.fromJson(const {
          'ok': true,
          'gateway': {'online': true},
          'providers': [
            {'agent': 'codex', 'label': 'Codex', 'status': 'online', 'statusLabel': '在线', 'totalLoaded': 5, 'partial': false},
          ],
          'tasks': [],
        });
        await vm.refreshSnapshot();
        await Future<void>.delayed(const Duration(milliseconds: 20));
        expect(vm.discovery!.codex.bridgeConnected, isTrue);
        expect(bridge.scanCalls, 2, reason: 'genuine offline -> online transition triggers single rescan');
      } finally {
        vm.dispose();
      }
    });

    test('auto-mode Antigravity pre-snapshot stale bridgeNote clears cleanly when live snapshot reports ready (#284)', () async {
      final bridge = _FakeBridge();
      bridge.nextDiscovery = AppsDiscoveryPayload.fromJson(const {
        'ok': true,
        'scannedAt': '2026-12-29T12:00:00Z',
        'apps': {
          'codex': {'app': 'codex', 'mode': 'auto', 'bindingStatus': 'auto', 'discovered': true, 'pathVerified': true},
          'antigravity': {
            'app': 'antigravity',
            'mode': 'auto',
            'bindingStatus': 'auto',
            'discovered': true,
            'pathVerified': true,
            'processRunning': true,
            'bridgeConnected': false,
            'sessionsReadable': false,
            'bridgeNote': '等待 Antigravity 桌面连接',
          },
          'claude': {'app': 'claude', 'mode': 'auto', 'bindingStatus': 'auto', 'discovered': true, 'pathVerified': true},
        },
      });
      bridge.nextSnapshot = WorkbenchSnapshot.fromJson(const {
        'ok': true,
        'gateway': {'online': true},
        'providers': [
          {'agent': 'antigravity', 'label': 'Antigravity', 'status': 'ready', 'statusLabel': '在线', 'totalLoaded': 4, 'partial': false},
        ],
        'tasks': [],
      });

      final vm = WorkbenchController(bridge: bridge, autoStart: false);
      try {
        await vm.scanApps();
        expect(vm.discovery!.antigravity.bridgeConnected, isFalse);
        expect(vm.discovery!.antigravity.bridgeNote, '等待 Antigravity 桌面连接');

        await vm.refreshSnapshot();
        expect(vm.discovery!.antigravity.bridgeConnected, isTrue);
        expect(vm.discovery!.antigravity.sessionsReadable, isTrue);
        expect(vm.discovery!.antigravity.bridgeNote, isNull, reason: 'stale pre-snapshot waiting note must not contradict live ready badges');
      } finally {
        vm.dispose();
      }
    });

    test('reverse online -> offline transition clears/updates stale online bridgeNote (#284)', () async {
      final bridge = _FakeBridge();
      bridge.nextDiscovery = AppsDiscoveryPayload.fromJson(const {
        'ok': true,
        'scannedAt': '2026-12-29T12:00:00Z',
        'apps': {
          'codex': {'app': 'codex', 'mode': 'auto', 'bindingStatus': 'auto', 'discovered': true, 'pathVerified': true},
          'antigravity': {
            'app': 'antigravity',
            'mode': 'auto',
            'bindingStatus': 'auto',
            'discovered': true,
            'pathVerified': true,
            'processRunning': true,
            'bridgeConnected': true,
            'sessionsReadable': true,
            'bridgeNote': '已连通 Antigravity Sidecar',
          },
          'claude': {'app': 'claude', 'mode': 'auto', 'bindingStatus': 'auto', 'discovered': true, 'pathVerified': true},
        },
      });
      bridge.nextSnapshot = WorkbenchSnapshot.fromJson(const {
        'ok': true,
        'gateway': {'online': true},
        'providers': [
          {'agent': 'antigravity', 'label': 'Antigravity', 'status': 'offline', 'statusLabel': '离线', 'error': 'Sidecar 端口未响应', 'totalLoaded': 0, 'partial': true},
        ],
        'tasks': [],
      });

      final vm = WorkbenchController(bridge: bridge, autoStart: false);
      try {
        await vm.scanApps();
        expect(vm.discovery!.antigravity.bridgeConnected, isTrue);

        // Provider goes offline
        await vm.refreshSnapshot();
        expect(vm.discovery!.antigravity.bridgeConnected, isFalse);
        expect(vm.discovery!.antigravity.sessionsReadable, isFalse);
        expect(vm.discovery!.antigravity.bridgeNote, 'Sidecar 端口未响应');

        // Gateway itself goes offline
        bridge.nextSnapshot = WorkbenchSnapshot.fromJson(const {
          'ok': true,
          'gateway': {'online': false},
          'providers': [],
          'tasks': [],
        });
        await vm.refreshSnapshot();
        expect(vm.discovery!.antigravity.bridgeConnected, isFalse);
        expect(vm.discovery!.antigravity.bridgeNote, isNot('已连通 Antigravity Sidecar'));
      } finally {
        vm.dispose();
      }
    });

    test('manual unrunning/invalid paths keep bridgeConnected=false and preserve multiInstanceNote & bindingInvalidReason (#284)', () async {
      final bridge = _FakeBridge();
      bridge.nextDiscovery = AppsDiscoveryPayload.fromJson(const {
        'ok': true,
        'scannedAt': '2026-12-29T12:00:00Z',
        'apps': {
          'codex': {
            'app': 'codex',
            'mode': 'manual',
            'bindingStatus': 'invalid',
            'bindingInvalidReason': '手动绑定的文件不存在',
            'discovered': true,
            'pathVerified': false,
            'bindingSaved': true,
            'processRunning': false,
            'bridgeConnected': false,
            'sessionsReadable': false,
          },
          'antigravity': {
            'app': 'antigravity',
            'mode': 'manual',
            'bindingStatus': 'valid',
            'discovered': true,
            'pathVerified': true,
            'bindingSaved': true,
            'processRunning': false,
            'multiInstanceNote': '检测到外部默认实例运行中，未归因到当前自定义路径。',
            'bridgeConnected': false,
            'sessionsReadable': false,
          },
          'claude': {'app': 'claude', 'mode': 'auto', 'bindingStatus': 'auto', 'discovered': true, 'pathVerified': true},
        },
      });
      bridge.nextSnapshot = WorkbenchSnapshot.fromJson(const {
        'ok': true,
        'gateway': {'online': true},
        'providers': [
          {'agent': 'codex', 'label': 'Codex', 'status': 'ready', 'statusLabel': '在线', 'totalLoaded': 3, 'partial': false},
          {'agent': 'antigravity', 'label': 'Antigravity', 'status': 'ready', 'statusLabel': '在线', 'totalLoaded': 2, 'partial': false},
        ],
        'tasks': [],
      });

      final vm = WorkbenchController(bridge: bridge, autoStart: false);
      try {
        await vm.scanApps();
        await vm.refreshSnapshot();
        expect(vm.discovery!.codex.bridgeConnected, isFalse);
        expect(vm.discovery!.codex.sessionsReadable, isFalse);
        expect(vm.discovery!.codex.bindingInvalidReason, '手动绑定的文件不存在');
        expect(vm.discovery!.antigravity.bridgeConnected, isFalse);
        expect(vm.discovery!.antigravity.sessionsReadable, isFalse);
        expect(vm.discovery!.antigravity.multiInstanceNote, '检测到外部默认实例运行中，未归因到当前自定义路径。');
      } finally {
        vm.dispose();
      }
    });
  });

  group('Round 3 progress, trace & composer safety invariants', () {
    test('resolveEffectiveProgress distinguishes determinate, indeterminate, background, completed, failed, offline honestly', () {
      final runningDeterminate = WorkbenchTaskItem.fromJson(const {
        'agent': 'codex',
        'id': 't-det',
        'title': '有计划的任务',
        'project': 'AgentRelay',
        'state': 'running',
        'group': 'running',
        'progress': {
          'active': true,
          'mode': 'determinate',
          'currentStep': '跑 flutter test',
          'startedAt': '2026-12-29T12:00:00Z',
          'completedSteps': 4,
          'totalSteps': 5,
        },
      });
      final pDet = resolveEffectiveProgress(runningDeterminate, null, gatewayOnline: true);
      expect(pDet.active, isTrue);
      expect(pDet.isDeterminate, isTrue);
      expect(pDet.fraction, closeTo(0.8, 0.001));
      expect(shouldShowTaskProgressBar(pDet), isTrue);

      final runningIndet = WorkbenchTaskItem.fromJson(const {
        'agent': 'antigravity',
        'id': 't-bg',
        'title': '后台构建',
        'project': 'AgentRelay',
        'state': 'background_running',
        'group': 'running',
        'backgroundRunning': true,
      });
      final pIndet = resolveEffectiveProgress(runningIndet, null, gatewayOnline: true);
      expect(pIndet.active, isTrue);
      expect(pIndet.isDeterminate, isFalse);
      expect(pIndet.fraction, isNull, reason: 'must never invent fake percentage without explicit plan steps');
      expect(pIndet.isBackground, isTrue);
      expect(shouldShowTaskProgressBar(pIndet), isTrue);

      final done = WorkbenchTaskItem.fromJson(const {
        'agent': 'codex',
        'id': 't-done',
        'title': '已完成任务',
        'project': 'AgentRelay',
        'state': 'completed',
        'group': 'completed',
        'hasExplicitCompletion': true,
      });
      final pDone = resolveEffectiveProgress(done, null, gatewayOnline: true);
      expect(pDone.active, isFalse);
      expect(pDone.mode, 'done');
      expect(shouldShowTaskProgressBar(pDone), isFalse, reason: 'completed idle thread hides progress bar');

      final pOffline = resolveEffectiveProgress(runningDeterminate, null, gatewayOnline: false);
      expect(pOffline.active, isFalse);
      expect(pOffline.mode, 'offline');
    });

    test('turn-bound stop requires verifiable turn/revision/cliTurn/desktopBinding+desktopTurn and forwards all fields', () async {
      final bridge = _FakeBridge();
      bridge.nextSnapshot = WorkbenchSnapshot.fromJson(const {
        'ok': true,
        'gateway': {'online': true},
        'tasks': [
          {
            'identityKey': 'claude|native|no-turn',
            'agent': 'claude',
            'id': 'no-turn',
            'scope': 'native',
            'title': '无轮次令牌',
            'project': 'P',
            'state': 'running',
            'group': 'running',
            'composer': {'canSend': false, 'canStop': true, 'stopMode': 'stop', 'runtimeKey': 'native'},
          },
          {
            'identityKey': 'claude|native|with-turn',
            'agent': 'claude',
            'id': 'with-turn',
            'scope': 'native',
            'title': '有桌面轮次令牌',
            'project': 'P',
            'state': 'running',
            'group': 'running',
            'composer': {
              'canSend': false,
              'canStop': true,
              'stopMode': 'stop',
              'runtimeKey': 'native',
              'desktopBinding': 'bind-1',
              'desktopTurn': 'dt-9',
            },
          },
        ],
      });
      final vm = WorkbenchController(bridge: bridge, autoStart: false);
      try {
        await vm.refreshSnapshot();
        final noTurn = vm.snapshot!.tasks[0];
        final withTurn = vm.snapshot!.tasks[1];

        expect(noTurn.composer!.canStopSafely, isFalse);
        final blocked = await vm.stopCurrentTask(noTurn);
        expect(blocked.ok, isFalse);
        expect(blocked.code, 'missing_turn_binding');
        expect(bridge.stopCalls, 0);

        expect(withTurn.composer!.canStopSafely, isTrue);
        final ok = await vm.stopCurrentTask(withTurn);
        expect(ok.ok, isTrue);
        expect(bridge.stopCalls, 1);
        expect(bridge.lastStopArgs?['desktopBinding'], 'bind-1');
        expect(bridge.lastStopArgs?['desktopTurn'], 'dt-9');
      } finally {
        vm.dispose();
      }
    });

    test('per-thread lock allows concurrent sends across DIFFERENT threads while isolating drafts & errors', () async {
      final bridge = _FakeBridge();
      final cA = Completer<WorkbenchCommandResponse>();
      final cB = Completer<WorkbenchCommandResponse>();
      bridge.sendHandler = (args) => args['id'] == 'A' ? cA.future : cB.future;
      bridge.nextSnapshot = WorkbenchSnapshot.fromJson(const {
        'ok': true,
        'gateway': {'online': true},
        'tasks': [
          {
            'identityKey': 'codex||A',
            'agent': 'codex',
            'id': 'A',
            'title': 'A',
            'project': 'P',
            'state': 'idle',
            'group': 'idle',
            'composer': {'canSend': true, 'sendMode': 'idle', 'canStop': false},
          },
          {
            'identityKey': 'antigravity||B',
            'agent': 'antigravity',
            'id': 'B',
            'title': 'B',
            'project': 'P',
            'state': 'idle',
            'group': 'idle',
            'composer': {'canSend': true, 'sendMode': 'idle', 'canStop': false, 'expectedRevision': 'rev-1'},
          },
        ],
      });
      final vm = WorkbenchController(bridge: bridge, autoStart: false);
      try {
        await vm.refreshSnapshot();
        final taskA = vm.snapshot!.tasks[0];
        final taskB = vm.snapshot!.tasks[1];
        vm.setDraft(taskA.identityKey, '发给 A');
        vm.setDraft(taskB.identityKey, '发给 B');

        final fA = vm.sendCurrentDraft(taskA);
        final fB = vm.sendCurrentDraft(taskB);
        expect(bridge.sendCalls, 2, reason: 'thread B must NOT be blocked by in-flight send on thread A');

        cA.complete(const WorkbenchCommandResponse(ok: false, code: 'failed', error: 'A 发送失败'));
        cB.complete(
          WorkbenchCommandResponse.fromJson({
            'ok': true,
            'receipt': {'opId': 'mismatch-op', 'agent': 'antigravity', 'id': 'B', 'status': 'accepted'},
          }),
        );
        await Future.wait([fA, fB]);

        expect(vm.draftFor(taskA.identityKey), '发给 A', reason: 'failed send keeps draft');
        expect(vm.composerErrorFor(taskA.identityKey), 'A 发送失败');
        expect(vm.draftFor(taskB.identityKey), '发给 B', reason: 'opId mismatch receipt must NOT clear draft');
      } finally {
        vm.dispose();
      }
    });

    test('Claude desktop-direct send forwards desktopBinding (64-hex) without falling through to CLI (#315)', () async {
      final bridge = _FakeBridge();
      Map<String, dynamic>? captured;
      bridge.sendHandler = (args) async {
        captured = args;
        return WorkbenchCommandResponse.fromJson({
          'ok': true,
          'receipt': {
            'opId': args['opId'],
            'agent': 'claude',
            'id': 'desk-1',
            'scope': 'native',
            'status': 'accepted',
          },
        });
      };
      const hex64 = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90';
      bridge.nextSnapshot = WorkbenchSnapshot.fromJson(const {
        'ok': true,
        'gateway': {'online': true},
        'tasks': [
          {
            'identityKey': 'claude|native|desk-1',
            'agent': 'claude',
            'id': 'desk-1',
            'scope': 'native',
            'title': 'Claude 桌面直连会话',
            'project': 'P',
            'state': 'idle',
            'group': 'idle',
            'composer': {
              'canSend': true,
              'sendMode': 'native',
              'canStop': false,
              'runtimeKey': 'native',
              'desktopBinding': hex64,
            },
          },
        ],
      });
      final vm = WorkbenchController(bridge: bridge, autoStart: false);
      try {
        await vm.refreshSnapshot();
        final task = vm.snapshot!.tasks.single;
        vm.setDraft(task.identityKey, '直连消息');
        final res = await vm.sendCurrentDraft(task);
        expect(res.ok, isTrue);
        expect(captured?['desktopBinding'], hex64);
        expect(captured?['mode'], 'native');
        expect(vm.draftFor(task.identityKey), isEmpty);
      } finally {
        vm.dispose();
      }
    });
  });
}
