// Adapted from https://github.com/ccch1mneyyy/dsh-Go (commit 8d197d8a9f0f77bdcaf953cc5c05e514425a1032)
// Source: app/lib/desktop/ui/desktop_title_bar.dart (GNU AGPL-3.0 in desktop-ui/LICENSE).
// Modified 2026-12-29 (Round 2) for AgentRelay Desktop UI:
// - Restored upstream 40px seamless continuous surface over AppBackdrop (zero solid bar or bottom divider)
// - Left: strictly the sidebar fold key aligned on foldKeyCentre = 34.0
// - Center: strictly centered 28px translucent search pill (width 220..380px, '搜索会话' + 'Ctrl K')
// - Right: minimal quiet icon keys (manual refresh, Light/Dark theme, OKLCH accent palette);
//   zero fake Windows caption buttons (WinForms provides native chrome) and zero clutter banners.

import 'package:flutter/material.dart';

import '../state/workbench_controller.dart';
import '../theme/theme.dart';
import 'desktop_bits.dart';
import 'desktop_shortcuts.dart';

class DesktopTitleBar extends StatelessWidget {
  const DesktopTitleBar({
    super.key,
    required this.controller,
    required this.searchController,
    required this.searchFocusNode,
    required this.onFold,
  });

  static const height = 40.0;

  /// Where the sidebar's key stands: on the line the sidebar's icons stand on.
  static const foldKeyCentre = 34.0;

  final WorkbenchController controller;
  final TextEditingController searchController;
  final FocusNode searchFocusNode;
  final VoidCallback onFold;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final colors = DshColors.of(context);
    final dark = theme.brightness == Brightness.dark;

    return SizedBox(
      height: height,
      child: Stack(
        children: [
          Positioned(
            left: foldKeyCentre - DesktopKey.defaultSize / 2,
            top: (height - DesktopKey.defaultSize) / 2,
            child: DesktopKey(
              key: const ValueKey('desktop-title-fold'),
              icon: AppIcons.sidebar,
              tooltip: controller.layout.folded
                  ? '展开左侧栏  ${commandKeys('B')}'
                  : '折叠左侧栏  ${commandKeys('B')}',
              onPressed: onFold,
            ),
          ),
          if (controller.managing)
            Positioned(left: 58,top:0,bottom:0,child:Align(alignment:Alignment.centerLeft,child:
              Text('AgentRelay', style:theme.textTheme.titleSmall?.copyWith(fontWeight:FontWeight.w700))))
          else Align(
            child: _TitleSearchPill(
              controller: searchController,
              focusNode: searchFocusNode,
              query: controller.searchQuery,
              onChanged: controller.setSearchQuery,
              onClear: () {
                searchController.clear();
                controller.setSearchQuery('');
              },
            ),
          ),
          Positioned(
            right: 10,
            top: 0,
            bottom: 0,
            child: Row(
              mainAxisSize: MainAxisSize.min,
              children: [
                DesktopKey(
                  key: const ValueKey('desktop-title-refresh'),
                  icon: AppIcons.refresh,
                  tooltip: controller.refreshingSnapshot ? '正在刷新…' : '立即刷新  ${commandKeys('R')}',
                  onPressed: controller.refreshingSnapshot
                      ? null
                      : () => controller.refreshSnapshot(fresh: true),
                ),
                const SizedBox(width: 2),
                DesktopKey(
                  key: const ValueKey('desktop-title-theme'),
                  icon: dark ? AppIcons.lightMode : AppIcons.darkMode,
                  tooltip: dark ? '切换到浅色晨雾主题' : '切换到深海石板深色主题',
                  onPressed: controller.toggleThemeMode,
                ),
                const SizedBox(width: 2),
                PopupMenuButton<AppAccent>(
                  key: const ValueKey('desktop-title-accent'),
                  tooltip: '配色主题（${controller.accent.label}）',
                  initialValue: controller.accent,
                  onSelected: controller.setAccent,
                  offset: const Offset(0, 34),
                  itemBuilder: (_) => [
                    for (final preset in AppAccent.presets)
                      PopupMenuItem<AppAccent>(
                        value: preset,
                        height: 36,
                        child: Row(
                          children: [
                            DecoratedBox(
                              decoration: BoxDecoration(
                                color: preset.seedFor(theme.brightness),
                                shape: BoxShape.circle,
                                border: Border.all(
                                  color: scheme.onSurface.withValues(alpha: 0.14),
                                  width: 0.5,
                                ),
                              ),
                              child: const SizedBox.square(dimension: 12),
                            ),
                            const SizedBox(width: 10),
                            Expanded(child: Text(preset.label, style: theme.textTheme.bodyMedium)),
                            if (preset == controller.accent)
                              Icon(AppIcons.check, size: 15, color: scheme.primary),
                          ],
                        ),
                      ),
                  ],
                  child: SizedBox.square(
                    dimension: DesktopKey.defaultSize,
                    child: Center(
                      child: Icon(AppIcons.palette, size: 16.5, color: colors.textTertiary),
                    ),
                  ),
                ),
                const SizedBox(width: 2),
                DesktopKey(
                  key: const ValueKey('desktop-title-shortcuts'),
                  icon: AppIcons.keyboard,
                  tooltip: '快捷键  ${commandKeys('/')}',
                  onPressed: () => showDesktopShortcuts(context),
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }
}

/// Strictly centered 28px translucent search pill matching upstream `_SearchField`.
class _TitleSearchPill extends StatefulWidget {
  const _TitleSearchPill({
    required this.controller,
    required this.focusNode,
    required this.query,
    required this.onChanged,
    required this.onClear,
  });

  final TextEditingController controller;
  final FocusNode focusNode;
  final String query;
  final ValueChanged<String> onChanged;
  final VoidCallback onClear;

  @override
  State<_TitleSearchPill> createState() => _TitleSearchPillState();
}

class _TitleSearchPillState extends State<_TitleSearchPill> {
  bool _hover = false;
  bool _focused = false;

  @override
  void initState() {
    super.initState();
    _focused = widget.focusNode.hasFocus;
    widget.focusNode.addListener(_onFocusChange);
  }

  @override
  void didUpdateWidget(_TitleSearchPill oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.focusNode != widget.focusNode) {
      oldWidget.focusNode.removeListener(_onFocusChange);
      widget.focusNode.addListener(_onFocusChange);
      _focused = widget.focusNode.hasFocus;
    }
  }

  void _onFocusChange() {
    if (mounted && _focused != widget.focusNode.hasFocus) {
      setState(() => _focused = widget.focusNode.hasFocus);
    }
  }

  @override
  void dispose() {
    widget.focusNode.removeListener(_onFocusChange);
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final colors = DshColors.of(context);
    final dark = theme.brightness == Brightness.dark;
    final hairline = DshSurfaces.of(context).card.hairline;
    final restFill = dark ? Colors.white.withValues(alpha: 0.055) : Colors.white.withValues(alpha: 0.56);
    final hoverFill = dark ? Colors.white.withValues(alpha: 0.085) : Colors.white.withValues(alpha: 0.72);
    final borderColor = _focused
        ? desktopFocusRing(context)
        : _hover
        ? Color.alphaBlend(scheme.primary.withValues(alpha: dark ? 0.28 : 0.22), hairline)
        : hairline;
    final width = (MediaQuery.sizeOf(context).width * 0.32).clamp(220.0, 380.0);

    return MouseRegion(
      onEnter: (_) => setState(() => _hover = true),
      onExit: (_) => setState(() => _hover = false),
      child: AnimatedContainer(
        duration: AppMotion.of(context, const Duration(milliseconds: 120)),
        curve: AppMotion.std,
        width: width,
        height: 28,
        decoration: BoxDecoration(
          color: (_hover || _focused) ? hoverFill : restFill,
          borderRadius: AppShape.radiusSm,
          border: Border.all(color: borderColor, width: _focused ? 1.0 : 0.5),
        ),
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 10),
          child: Row(
            children: [
              Icon(AppIcons.search, size: 15, color: colors.textTertiary),
              const SizedBox(width: 8),
              Expanded(
                child: TextField(
                  key: const ValueKey('desktop-search-input'),
                  controller: widget.controller,
                  focusNode: widget.focusNode,
                  onChanged: widget.onChanged,
                  style: theme.textTheme.bodySmall?.copyWith(color: scheme.onSurface, fontSize: 12.5, height: 1.2),
                  decoration: InputDecoration(
                    isDense: true,
                    filled: false,
                    border: InputBorder.none,
                    enabledBorder: InputBorder.none,
                    focusedBorder: InputBorder.none,
                    contentPadding: const EdgeInsets.symmetric(vertical: 5),
                    hintText: '搜索会话',
                    hintStyle: theme.textTheme.bodySmall?.copyWith(color: colors.textTertiary, fontSize: 12.5),
                  ),
                ),
              ),
              if (widget.query.isNotEmpty)
                MouseRegion(
                  cursor: SystemMouseCursors.click,
                  child: GestureDetector(
                    onTap: widget.onClear,
                    child: Padding(
                      padding: const EdgeInsets.only(left: 4),
                      child: Icon(AppIcons.close, size: 14, color: colors.textTertiary),
                    ),
                  ),
                )
              else
                const KeyCaps('Ctrl K'),
            ],
          ),
        ),
      ),
    );
  }
}
