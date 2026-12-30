import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

import '../lib/main.dart';
import '../lib/models/workbench_models.dart';
import '../lib/state/workbench_controller.dart';
import 'qa_receipts_test.dart' as previous;

class KeyboardDriver extends previous.R3Host {
  @override
  void dismissBootShell() {}

  @override
  Future<WorkbenchTaskDetail> getTaskDetail({
    required WorkbenchAgent agent,
    required String id,
    String? scope,
  }) async => WorkbenchTaskDetail.fromJson({
    ...row(scope!),
    'ok': true,
    'messages': [
      for (int i = 0; i < 20; i++) {'id': 'msg$i', 'role': 'assistant', 'text': '复测底部悬浮条 $i'},
    ],
  });

  @override
  Map<String, dynamic> row(String s) => {
    ...super.row(s),
    'title': '修复登录重复提交并校验自定义长标题，继续检查切换后输入位置、按钮状态和窗口自适应能力',
    'progress': {
      'active': true,
      'mode': 'determinate',
      'currentStep': '模拟登录测试',
      'completedSteps': 4,
      'totalSteps': 5,
      'elapsedMs': 19000,
    },
  };
}

void main() {
  for (final spec in const [
    (2560, 1440),
    (2048, 1152),
    (1707, 960),
    (1280, 800),
    (1120, 800),
    (1024, 530),
    (900, 530),
    (854, 530),
    (720, 530),
    (640, 530),
  ]) {
    final width = spec.$1;
    final height = spec.$2;
    testWidgets('CJK + live layout ${width}x${height}px (0px occlusion on 20 messages + 7-line draft)', (tt) async {
      tt.view.physicalSize = Size(width.toDouble(), height.toDouble());
      tt.view.devicePixelRatio = 1;
      addTearDown(tt.view.reset);

      final host = KeyboardDriver();
      final vm = WorkbenchController(bridge: host, autoStart: false);
      await vm.refreshSnapshot();
      final task = vm.snapshot!.tasks.first;
      await vm.selectTask(task);

      final input = find.byKey(const ValueKey('composer-text-field'));
      final dock = find.byKey(const ValueKey('floating-composer'));
      final strip = find.byKey(const ValueKey('task-progress-bar'));
      try {
        await tt.pumpWidget(AgentRelayDesktopApp(controller: vm));
        await tt.pump(const Duration(milliseconds: 370));
        await tt.pump(const Duration(milliseconds: 380));
        expect(input, findsOneWidget);
        expect(strip, findsOneWidget);

        final a = tt.getRect(dock);
        final b = tt.getRect(strip);
        if (width == 1280) {
          expect(a.left, closeTo(297, 2));
          expect(a.right, closeTo(908, 2));
          expect(a.height, closeTo(48, 2));
          expect(b.height, closeTo(36, 2));
          expect(a.top - b.bottom, closeTo(6, 2));
        }
        if (width >= 1707) {
          // Exact upstream QHD calibration (#316): right inspector = 420px, composer = 696px,
          // header centered within 960px around center axis between 285 and (width - 421)!
          expect(a.width, closeTo(696.0, 2.0), reason: 'QHD composer width must match upstream 696px');
          expect(b.width, closeTo(696.0, 2.0), reason: 'QHD task bar width must match upstream 696px');
          final centerPaneCenter = 285.0 + (width - 285.0 - 421.0) / 2.0;
          expect((a.center.dx - centerPaneCenter).abs(), lessThan(4.0), reason: 'QHD composer must be centered');
          final headerPill = tt.getRect(find.byKey(const ValueKey('chat-title-pill')));
          final expectedHeaderLeft = (centerPaneCenter - 480.0) + 16.0;
          expect(
            (headerPill.left - expectedHeaderLeft).abs(),
            lessThan(16.0),
            reason: 'QHD floating header aligns with 960px centered header band',
          );
        }
        expect(tt.takeException(), null, reason: 'initial layout');

        await tt.tap(input);
        await tt.pump();
        await tt.enterText(input, List.filled(7, '中文多行输入，测试继续输入并保持焦点。').join('\n'));
        await tt.pump();
        await tt.pump(const Duration(milliseconds: 400));

        final sc = find.byKey(const ValueKey('task-reading-scroll'));
        final scrollable = find.descendant(of: sc, matching: find.byType(Scrollable)).first;
        final scroll = tt.state<ScrollableState>(scrollable);
        scroll.position.jumpTo(scroll.position.maxScrollExtent);
        await tt.pump();
        await tt.pump(const Duration(milliseconds: 410));

        final last = find.textContaining('复测底部悬浮条 19');
        final bottom = tt.getRect(last.first).bottom;
        final top = tt.getRect(strip).top;
        expect(bottom, lessThanOrEqualTo(top), reason: 'last message behind 6-line draft at width=$width');
      } finally {
        await tt.pumpWidget(const SizedBox.shrink());
        await tt.pump();
        vm.dispose();
      }
    });
  }

  testWidgets('Smart bottom-stickiness follows dock growth when near bottom, stays put when reading earlier messages', (tt) async {
    tt.view.physicalSize = const Size(1280, 800);
    tt.view.devicePixelRatio = 1;
    addTearDown(tt.view.reset);

    final host = KeyboardDriver();
    final vm = WorkbenchController(bridge: host, autoStart: false);
    await vm.refreshSnapshot();
    await vm.selectTask(vm.snapshot!.tasks.first);

    final input = find.byKey(const ValueKey('composer-text-field'));
    final strip = find.byKey(const ValueKey('task-progress-bar'));
    try {
      await tt.pumpWidget(AgentRelayDesktopApp(controller: vm));
      await tt.pumpAndSettle();

      final sc = find.byKey(const ValueKey('task-reading-scroll'));
      final scroll = tt.state<ScrollableState>(find.descendant(of: sc, matching: find.byType(Scrollable)).first);

      // Case 1: scrolled to bottom -> composer grows -> automatically keeps last message above dock!
      scroll.position.jumpTo(scroll.position.maxScrollExtent);
      await tt.pumpAndSettle();

      await tt.tap(input);
      await tt.pump();
      await tt.enterText(input, List.filled(7, '贴底跟随测试行').join('\n'));
      await tt.pumpAndSettle();

      final lastBottom = tt.getRect(find.textContaining('复测底部悬浮条 19').first).bottom;
      final stripTop = tt.getRect(strip).top;
      expect(lastBottom, lessThanOrEqualTo(stripTop), reason: 'must auto-follow bottom when user was at bottom');

      // Case 2: user clears draft, scrolls UP to read message 0, then grows composer -> MUST NOT yank scroll down!
      await tt.enterText(input, '');
      await tt.pumpAndSettle();
      scroll.position.jumpTo(0.0);
      await tt.pumpAndSettle();
      expect(scroll.position.pixels, closeTo(0.0, 1.0));

      await tt.enterText(input, List.filled(7, '上翻不抢滚动测试行').join('\n'));
      await tt.pumpAndSettle();
      expect(scroll.position.pixels, closeTo(0.0, 1.0), reason: 'must NEVER jump to bottom when user scrolled up');
    } finally {
      await tt.pumpWidget(const SizedBox.shrink());
      await tt.pump();
      vm.dispose();
    }
  });
}
