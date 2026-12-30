import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import '../lib/bridge/workbench_bridge.dart';
import '../lib/theme/theme.dart';
import '../lib/views/event_storage_card.dart';

class StorageFixture implements WorkbenchBridge, EventStorageBridge {
  final calls = <EventStorageAction>[];
  bool refuse = false;
  bool cancel = false;
  int days = 0;
  String path =
      'E:/AgentRelayData/Antigravity/deskduo-bridge-0123456789abcdef0123456789abcdef/events';

  @override
  Future<Map<String, dynamic>> eventStorage(EventStorageAction action,
      {int days = 0, bool picked = false}) async {
    calls.add(action);
    if (refuse) return {'ok': false, 'error': '目录不可用'};
    if (cancel) return {'ok': true, 'cancelled': true};
    if (action == EventStorageAction.choose)
      return {'ok': true, 'path': 'D:/测试位置/events'};
    if (action == EventStorageAction.save) {
      if (picked) path = 'D:/测试位置/events';
      this.days = days;
    }
    return {
      'ok': true,
      'path': path,
      'days': this.days,
      'count': 42,
      'bytes': 1073741824,
      'expiring': 7,
      'expiringBytes': 1048576
    };
  }

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

void main() {
  for (final width in [340, 980]) {
    testWidgets('storage review, cancel and save at width $width', (t) async {
      final bridge = StorageFixture();
      t.view.devicePixelRatio = 1;
      t.view.physicalSize = Size(width.toDouble(), 850);
      addTearDown(t.view.reset);
      await t.pumpWidget(MaterialApp(
          theme: width == 340 ? buildDarkTheme() : buildLightTheme(),
          home: Scaffold(
              body: SingleChildScrollView(
                  child: EventStorageCard(bridge: bridge)))));
      await t.pumpAndSettle();
      Future<void> click(String key) async {
        final w = find.byKey(ValueKey(key));
        await t.ensureVisible(w);
        await t.pumpAndSettle();
        await t.tap(w);
        await t.pumpAndSettle();
        expect(t.takeException(), isNull);
      }

      expect(bridge.calls, [EventStorageAction.status]);
      expect(
          t
              .widget<ChoiceChip>(find.byKey(const ValueKey('storage-days-0')))
              .selected,
          isTrue);
      expect(
          t
              .widget<FilledButton>(find.byKey(const ValueKey('storage-save')))
              .onPressed,
          isNull);
      await click('storage-days-3');
      await click('storage-inspect');
      expect(find.textContaining('将清理 7 个文件'), findsOneWidget);
      expect(bridge.days, 0);
      await click('storage-pick');
      expect(find.textContaining('原有文件继续保留'), findsOneWidget);
      expect(find.textContaining('将清理 7 个文件'), findsNothing);
      await click('storage-cancel');
      expect(bridge.calls.contains(EventStorageAction.save), isFalse);
      expect(find.textContaining('不会自动删除'), findsOneWidget);
      await click('storage-pick');
      await click('storage-days-7');
      bridge.cancel = true;
      await click('storage-save');
      expect(bridge.days, 0);
      bridge.cancel = false;
      bridge.refuse = true;
      await click('storage-save');
      expect(find.text('目录不可用'), findsOneWidget);
      expect(bridge.days, 0);
      bridge.refuse = false;
      await click('storage-save');
      expect(bridge.days, 7);
      expect(bridge.path, 'D:/测试位置/events');
      await click('storage-days-0');
      await click('storage-save');
      expect(bridge.days, 0);
    });
  }
}
