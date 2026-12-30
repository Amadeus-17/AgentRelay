import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import '../lib/models/workbench_models.dart';
import '../lib/state/workbench_controller.dart';
import '../lib/theme/theme.dart';
import '../lib/views/reply_markdown.dart';
import 'qa_receipts_test.dart' show R3Host;

void main() {
  test('A missing connection flag is distinct from an offline device', () {
    final unknown = WorkbenchDeviceSummary.fromJson({'name': '旧设备'});
    final offline =
        WorkbenchDeviceSummary.fromJson({'name': '已退出', 'connected': false});
    final live =
        WorkbenchDeviceSummary.fromJson({'name': '在线', 'connected': true});
    expect(unknown.connectionKnown, isFalse);
    expect(offline.connectionKnown, isTrue);
    expect(offline.connected, isFalse);
    expect(live.connected, isTrue);
  });

  for (final width in [330, 720]) {
    testWidgets('Chinese GFM at $width logical px', (tester) async {
      final controller =
          WorkbenchController(bridge: R3Host(), autoStart: false);
      addTearDown(controller.dispose);
      tester.view.physicalSize = Size(width.toDouble(), 980);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.reset);
      const message = '''
### 阶段 2 清理与机器状态

**主力归档校验**，耗时 `1d 18h`。

- ✅ 设备在线
- ❌ 示例错误

| 文件 | 校验值 | 通过 | 备注 |
|---|---|---|---|
| main.pdf | 16/16 | 是 | 已存档 |

```python
print("**keep**")
```

[安装包](E:/temp/a.exe)

![图片示例](https://example.invalid/test.png)
''';
      await tester.pumpWidget(MaterialApp(
          theme: width < 500 ? buildDarkTheme() : buildLightTheme(),
          home: Scaffold(
              body: SingleChildScrollView(
                  child:
                      ReplyMarkdown(text: message, controller: controller)))));
      await tester.pumpAndSettle();
      expect(find.textContaining('阶段 2 清理与机器状态'), findsOneWidget);
      expect(find.textContaining('###'), findsNothing);
      expect(find.textContaining('**主力'), findsNothing);
      expect(find.textContaining('✅ 设备在线'), findsOneWidget);
      expect(find.byType(Table), findsOneWidget);
      expect(find.byType(Image), findsNothing);
      expect(find.textContaining('print("**keep**")'), findsOneWidget);
      expect(find.byTooltip('复制代码'), findsOneWidget);
      expect(find.textContaining('E:/temp/'), findsNothing);
      expect(tester.takeException(), isNull);
    });
  }
}
