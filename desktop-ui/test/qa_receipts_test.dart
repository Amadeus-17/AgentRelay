import 'dart:async';
import 'package:flutter_test/flutter_test.dart';
import '../lib/bridge/workbench_bridge.dart';
import '../lib/models/workbench_models.dart';
import '../lib/state/workbench_controller.dart';
import '../lib/state/workbench_semantics.dart';

class R3Host implements WorkbenchBridge {
  String version = 'r1';
  bool dead = false;
  int sends = 0, stops = 0;
  String reply = 'accepted';
  final List<String> sentOps = [];
  Completer<void>? wait;
  bool wrongTarget = false;
  Map<String, dynamic> row(String s) => {
    'agent': 'claude',
    'id': 'same',
    'scope': s,
    'identityKey': 'claude|$s|same',
    'title': '相同的标题',
    'state': 'running',
    'group': 'running',
    'runId': version,
    'updatedAt': '2026-01-01T00:01:00Z',
    'composer': {
      'canSend': true,
      'canStop': true,
      'expectedTurnId': version,
      'sendMode': 'steer',
      'runtimeKey': s,
      'cliTurn': version,
    },
  };
  @override
  Future<WorkbenchSnapshot> getSnapshot({bool fresh = false}) async =>
      WorkbenchSnapshot.fromJson({'ok': true, 'gateway': {'online': !dead}, 'tasks': [row('native'), row('wsl')]});
  @override
  Future<WorkbenchTaskDetail> getTaskDetail({
    required WorkbenchAgent agent,
    required String id,
    String? scope,
  }) async => WorkbenchTaskDetail.fromJson({
    ...row(scope!),
    'ok': true,
    'messages': [
      {'id': 'msg', 'role': 'assistant', 'text': version},
    ],
  });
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
    sends++;
    sentOps.add(opId);
    if (wait != null) await wait!.future;
    return WorkbenchCommandResponse.fromJson({
      'ok': true,
      'receipt': {
        'opId': opId,
        'agent': agent.wire,
        'id': wrongTarget ? 'other' : id,
        'scope': scope,
        'status': reply,
        'at': '2026-01-01T01:00:00Z',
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
    stops++;
    if (wait != null) await wait!.future;
    return WorkbenchCommandResponse.fromJson({
      'ok': true,
      'receipt': {'opId': opId, 'agent': agent.wire, 'id': id, 'scope': scope, 'status': reply},
    });
  }

  @override
  String readLocalSetting(String key) => '';
  @override
  void setStreamActive(bool active) {}
  @override
  void dispose() {}
  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

void main() {
  late R3Host host;
  late WorkbenchController vm;
  late WorkbenchTaskItem task, b;
  setUp(() async {
    host = R3Host();
    vm = WorkbenchController(bridge: host, autoStart: false);
    await vm.refreshSnapshot();
    task = vm.snapshot!.tasks.first;
    b = vm.snapshot!.tasks.last;
    await vm.selectTask(task);
    vm.setDraft(task.identityKey, '中文草稿');
    vm.setDraft(b.identityKey, 'WSL 另一份');
  });
  tearDown(() {
    vm.dispose();
  });
  test('Late receipt does not wipe new edit or another scope', () async {
    host.wait = Completer<void>();
    final sent = vm.sendCurrentDraft(task);
    await vm.selectTask(b);
    vm.setDraft(task.identityKey, '第二段');
    host.wait!.complete();
    await sent;
    expect(host.sends, 1);
    expect(vm.draftFor(task.identityKey), '第二段');
    expect(vm.draftFor(b.identityKey), 'WSL 另一份');
  });
  test('double Enter invokes once', () async {
    host.wait = Completer<void>();
    final sent = vm.sendCurrentDraft(task);
    final result = await vm.sendCurrentDraft(task);
    expect(result.ok, isFalse);
    host.wait!.complete();
    await sent;
    expect(host.sends, 1);
    expect(vm.draftFor(task.identityKey), '');
  });
  for (final reply in ['failed', 'pending', 'unknown', 'applied', 'accepted', 'queued']) {
    test('receipt $reply', () async {
      host.reply = reply;
      await vm.sendCurrentDraft(task);
      expect(host.sends, 1);
      expect(vm.draftFor(b.identityKey), 'WSL 另一份');
      expect(vm.draftFor(task.identityKey), ['applied', 'accepted', 'queued'].contains(reply) ? '' : '中文草稿');
      if (['pending', 'unknown'].contains(reply)) {
        await vm.sendCurrentDraft(task);
        expect(host.sentOps.toSet().length, 1, reason: 'do not duplicate on uncertain delivery');
      }
    });
  }
  test('offline blocks stale composer', () async {
    host.dead = true;
    await vm.refreshSnapshot();
    await vm.sendCurrentDraft(task);
    expect(host.sends, 0);
  });
  test('missing capability on a legacy snapshot should not offer send', () {
    final t = WorkbenchTaskItem.fromJson({'id': 'old', 'agent': 'codex', 'state': 'idle'});
    expect(resolveEffectiveComposerCapability(t, null, gatewayOnline: true).canSend, false);
  });
  test('a receipt for another target cannot clear the current draft', () async {
    host.wrongTarget = true;
    await vm.sendCurrentDraft(task);
    expect(vm.draftFor(task.identityKey), '中文草稿');
  });
  test('send and stop cannot overlap on one thread', () async {
    host.wait = Completer<void>();
    final first = vm.sendCurrentDraft(task);
    final other = vm.stopCurrentTask(task);
    host.wait!.complete();
    await first;
    await other;
    expect(host.sends + host.stops, 1);
  });
}
