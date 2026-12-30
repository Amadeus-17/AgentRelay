import 'dart:async';

import 'package:flutter_test/flutter_test.dart';

import '../lib/state/workbench_controller.dart';
import 'qa_receipts_test.dart' as base;

class _DesktopFixture extends base.R3Host {
  @override
  Map<String, dynamic> row(String s) {
    final item = super.row(s);
    item['composer'] = {
      'canSend': true,
      'sendMode': 'queue',
      'runtimeKey': s,
      'desktopBinding': 'a' * 64,
      'desktopTurn': version,
      'canStop': true,
    };
    return item;
  }
}

void main() {
  const photo = {'mimeType': 'image/png', 'data': 'image1'};
  const replacement = {'mimeType': 'image/webp', 'data': 'image2'};
  test('image drafts and late receipts stay with the original runtime',
      () async {
    final host = _DesktopFixture();
    final vm = WorkbenchController(bridge: host, autoStart: false);
    addTearDown(vm.dispose);
    await vm.refreshSnapshot();
    final first = vm.snapshot!.tasks.first, other = vm.snapshot!.tasks.last;
    vm.updateImages(first.identityKey, [photo]);
    vm.setDraft(first.identityKey, '文字');
    vm.updateImages(other.identityKey, [replacement]);
    host.wait = Completer<void>();
    final response = vm.sendCurrentDraft(first);
    await vm.selectTask(other);
    host.wait!.complete();
    expect((await response).isConfirmedAccepted, isTrue);
    expect(vm.imagesFor(first.identityKey), isEmpty);
    expect(vm.imagesFor(other.identityKey), [replacement]);
    vm.clearDraft(other.identityKey);
    expect(vm.imagesFor(other.identityKey), isEmpty);
  });
  test('image retry preserves opId and changes it after attachment replacement',
      () async {
    final host = _DesktopFixture()..reply = 'unknown';
    final vm = WorkbenchController(bridge: host, autoStart: false);
    addTearDown(vm.dispose);
    await vm.refreshSnapshot();
    final task = vm.snapshot!.tasks.first;
    vm.setDraft(task.identityKey, '请检查');
    vm.updateImages(task.identityKey, [photo]);
    await vm.sendCurrentDraft(task);
    await vm.sendCurrentDraft(task);
    expect(vm.imagesFor(task.identityKey), [photo]);
    expect(host.sentOps.length, 2);
    expect(host.sentOps.toSet().length, 1);
    vm.updateImages(task.identityKey, [replacement]);
    await vm.sendCurrentDraft(task);
    expect(host.sentOps.toSet().length, 2);
  });
  test(
      'Claude CLI or missing caption keeps the image, never silently sends only text',
      () async {
    for (final host in [base.R3Host(), _DesktopFixture()]) {
      final vm = WorkbenchController(bridge: host, autoStart: false);
      addTearDown(vm.dispose);
      await vm.refreshSnapshot();
      final task = vm.snapshot!.tasks.first;
      vm.setDraft(task.identityKey, host is _DesktopFixture ? '' : '不可单独发出');
      vm.updateImages(task.identityKey, [photo]);
      expect((await vm.sendCurrentDraft(task)).ok, isFalse);
      expect(host.sends, 0);
      expect(vm.imagesFor(task.identityKey), [photo]);
    }
  });
}
