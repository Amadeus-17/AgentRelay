// Adapted from https://github.com/ccch1mneyyy/dsh-Go (commit 8d197d8a9f0f77bdcaf953cc5c05e514425a1032)
// Source: app/lib/desktop/ui/desktop_shortcuts.dart (GNU AGPL-3.0 in desktop-ui/LICENSE).
// Modified 2026-12-29 for AgentRelay Desktop UI: mapped real AgentRelay shortcuts
// (Ctrl+K search, Ctrl+B fold sidebar, Ctrl+R refresh, Ctrl+1..3 sections, Ctrl+/ help, Esc back/close)
// using a global HardwareKeyboard handler so shortcuts work immediately on first render without
// requiring an initial click, while preserving full IME composition protection.

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import '../theme/theme.dart';
import 'desktop_bits.dart';
import 'desktop_layout_state.dart';

class DesktopShortcuts extends StatefulWidget {
  const DesktopShortcuts({
    super.key,
    required this.onSearch,
    required this.onRefresh,
    required this.onSection,
    required this.onFold,
    required this.onBack,
    required this.child,
  });

  final VoidCallback onSearch;
  final VoidCallback onRefresh;
  final ValueChanged<DesktopSection> onSection;
  final VoidCallback onFold;
  final VoidCallback onBack;
  final Widget child;

  @override
  State<DesktopShortcuts> createState() => _DesktopShortcutsState();
}

class _DesktopShortcutsState extends State<DesktopShortcuts> {
  @override
  void initState() {
    super.initState();
    HardwareKeyboard.instance.addHandler(_onKeyEvent);
  }

  @override
  void dispose() {
    HardwareKeyboard.instance.removeHandler(_onKeyEvent);
    super.dispose();
  }

  bool _onKeyEvent(KeyEvent event) {
    if (!mounted) return false;
    if (event is! KeyDownEvent) return false;
    if (desktopImeComposing()) return false;

    final kb = HardwareKeyboard.instance;
    final ctrlOnly = kb.isControlPressed && !kb.isAltPressed && !kb.isMetaPressed && !kb.isShiftPressed;
    final noMod = !kb.isControlPressed && !kb.isAltPressed && !kb.isMetaPressed && !kb.isShiftPressed;
    final key = event.logicalKey;

    if (noMod && key == LogicalKeyboardKey.escape) {
      // Let active modal routes pop first if any dialog is on top.
      final nav = Navigator.maybeOf(context);
      if (nav != null && nav.canPop()) {
        nav.maybePop();
        return true;
      }
      widget.onBack();
      return true;
    }

    if (!ctrlOnly || (ModalRoute.of(context)?.isCurrent == false)) return false;

    if (key == LogicalKeyboardKey.keyB) {
      widget.onFold();
      return true;
    }
    if (key == LogicalKeyboardKey.keyK) {
      widget.onSearch();
      return true;
    }
    if (key == LogicalKeyboardKey.keyR) {
      widget.onRefresh();
      return true;
    }
    if (key == LogicalKeyboardKey.digit0) {
      widget.onSection(DesktopSection.gateway);
      return true;
    }
    if (key == LogicalKeyboardKey.digit1) {
      widget.onSection(DesktopSection.tasks);
      return true;
    }
    if (key == LogicalKeyboardKey.digit2) {
      widget.onSection(DesktopSection.apps);
      return true;
    }
    if (key == LogicalKeyboardKey.digit3) {
      widget.onSection(DesktopSection.devices);
      return true;
    }
    if (key == LogicalKeyboardKey.slash) {
      showDesktopShortcuts(context);
      return true;
    }
    return false;
  }

  @override
  Widget build(BuildContext context) => widget.child;
}

Future<void> showDesktopShortcuts(BuildContext context) => showDialog<void>(
  context: context,
  builder: (_) => const _ShortcutSheet(),
);

class _ShortcutSheet extends StatelessWidget {
  const _ShortcutSheet();

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final rows = <(String, List<String>)>[
      ('返回网关概览', ['Ctrl', '0']),
      ('进入工作台并搜索', ['Ctrl', 'K']),
      ('折叠 / 展开左侧栏', ['Ctrl', 'B']),
      ('立即刷新任务快照', ['Ctrl', 'R']),
      ('切换到任务工作台', ['Ctrl', '1']),
      ('切换到应用与路径', ['Ctrl', '2']),
      ('切换到设备管理', ['Ctrl', '3']),
      ('返回总览 / 收起弹窗', ['Esc']),
      ('查看快捷键说明', ['Ctrl', '/']),
    ];
    return Dialog(
      backgroundColor: theme.colorScheme.surfaceContainerHigh,
      shape: AppShape.dialog,
      child: ConstrainedBox(
        constraints: const BoxConstraints(maxWidth: 380),
        child: Padding(
          padding: const EdgeInsets.fromLTRB(22, 20, 22, 16),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Row(
                children: [
                  Expanded(
                    child: Text(
                      '桌面快捷键',
                      style: theme.textTheme.titleMedium?.copyWith(fontWeight: FontWeight.w600),
                    ),
                  ),
                  DesktopKey(
                    icon: AppIcons.close,
                    tooltip: '关闭',
                    onPressed: () => Navigator.of(context).pop(),
                  ),
                ],
              ),
              const SizedBox(height: 12),
              for (final (what, keys) in rows)
                Padding(
                  padding: const EdgeInsets.symmetric(vertical: 5),
                  child: Row(
                    children: [
                      Expanded(child: Text(what, style: theme.textTheme.bodyMedium)),
                      for (var i = 0; i < keys.length; i++) ...[
                        if (i > 0) const SizedBox(width: 4),
                        KeyCaps(keys[i]),
                      ],
                    ],
                  ),
                ),
            ],
          ),
        ),
      ),
    );
  }
}
