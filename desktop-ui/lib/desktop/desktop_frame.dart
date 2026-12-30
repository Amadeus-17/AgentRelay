// Adapted from https://github.com/ccch1mneyyy/dsh-Go (commit 8d197d8a9f0f77bdcaf953cc5c05e514425a1032)
// Source: app/lib/desktop/ui/desktop_frame.dart & app/lib/ui/shell/adaptive/adaptive_scaffold.dart (GNU AGPL-3.0).
// Modified 2026-12-29 for AgentRelay Desktop UI:
// - Hosts DesktopTitleBar, animated collapsible/resizable DesktopSidebar + draggable _Edge hairline,
//   center reading/workbench column + collapsible right inspector (gracefully collapsing to slide-over
//   on narrow viewports like 1024x680 / 125% / 150% DPI), Apps & Paths page, and Devices & Settings page.

import 'dart:ui' show lerpDouble;

import 'package:flutter/material.dart';

import '../bridge/ui_diagnostics.dart';
import '../state/workbench_controller.dart';
import '../theme/theme.dart';
import '../views/apps_paths_page.dart';
import '../views/devices_settings_page.dart';
import '../views/gateway_overview.dart';
import '../views/network_settings_page.dart';
import '../views/task_detail_inspector.dart';
import '../views/workbench_center_pane.dart';
import 'desktop_bits.dart';
import 'desktop_layout_state.dart';
import 'desktop_shortcuts.dart';
import 'desktop_sidebar.dart';
import 'desktop_title_bar.dart';
import 'right_click.dart';

class DesktopFrame extends StatefulWidget {
  const DesktopFrame({super.key, required this.controller});

  final WorkbenchController controller;

  @override
  State<DesktopFrame> createState() => _DesktopFrameState();
}

class _DesktopFrameState extends State<DesktopFrame> with SingleTickerProviderStateMixin {
  late final AnimationController _fold = AnimationController(
    vsync: this,
    value: widget.controller.layout.folded ? 1.0 : 0.0,
  );
  final TextEditingController _searchController = TextEditingController();
  final FocusNode _searchFocusNode = FocusNode();
  bool _narrowDrawerOpen = false;
  double? _lastFoldTarget;

  @override
  void initState() {
    super.initState();
    widget.controller.addListener(_onControllerChanged);
    _lastFoldTarget = widget.controller.layout.folded ? 1.0 : 0.0;
  }

  @override
  void didUpdateWidget(DesktopFrame oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.controller != widget.controller) {
      oldWidget.controller.removeListener(_onControllerChanged);
      widget.controller.addListener(_onControllerChanged);
    }
  }

  void _onControllerChanged() {
    if (!mounted) return;
    if (widget.controller.managing) _narrowDrawerOpen = false;
    final target = widget.controller.layout.folded ? 1.0 : 0.0;
    if (target != _lastFoldTarget) {
      _lastFoldTarget = target;
      _fold.animateTo(
        target,
        duration: AppMotion.of(context, AppMotion.emphasized),
        curve: AppMotion.glide,
      );
    }
    if (_searchController.text != widget.controller.searchQuery) {
      _searchController.value = TextEditingValue(
        text: widget.controller.searchQuery,
        selection: TextSelection.collapsed(offset: widget.controller.searchQuery.length),
      );
    }
    setState(() {});
  }

  @override
  void dispose() {
    widget.controller.removeListener(_onControllerChanged);
    _fold.dispose();
    _searchController.dispose();
    _searchFocusNode.dispose();
    super.dispose();
  }

  void _focusSearch() {
    if (widget.controller.managing) {
      widget.controller.setSection(DesktopSection.tasks);
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if(mounted && !widget.controller.managing) _focusSearch();
      });
      return;
    }
    _searchFocusNode.requestFocus();
    _searchController.selection = TextSelection(
      baseOffset: 0,
      extentOffset: _searchController.text.length,
    );
  }

  void _handleEscape() {
    if (_narrowDrawerOpen) {
      setState(() => _narrowDrawerOpen = false);
      return;
    }
    if (_searchFocusNode.hasFocus) {
      if (_searchController.text.isNotEmpty) {
        _searchController.clear();
        widget.controller.setSearchQuery('');
      } else {
        _searchFocusNode.unfocus();
      }
      return;
    }
    final primaryFocus = FocusManager.instance.primaryFocus;
    final focusedEditable = primaryFocus?.context?.findAncestorStateOfType<EditableTextState>();
    if (focusedEditable != null && !_searchFocusNode.hasFocus) {
      primaryFocus?.unfocus();
      return;
    }
    if (widget.controller.section != DesktopSection.tasks) {
      widget.controller.setSection(DesktopSection.gateway);
      return;
    }
    if (widget.controller.selectedTask != null) {
      widget.controller.clearSelection();
    }
  }

  @override
  Widget build(BuildContext context) {
    final ctrl = widget.controller;
    final layout = ctrl.layout;
    final hairline = DshSurfaces.of(context).chrome.hairline;
    publishUiDiagnosticsState({
      'section': ctrl.section.name,
      'sidebarFolded': layout.folded,
      'themeMode': ctrl.themeMode == ThemeMode.dark ? 'dark' : 'light',
      'accent': ctrl.accent.id,
      'selectedIdentityKey': ctrl.managing ? null : ctrl.selectedIdentityKey,
      'inspectorOpen': ctrl.inspectorOpen,
      'inspectorTabIndex': ctrl.inspectorTabIndex,
      'taskCount': ctrl.managing ? 0 : ctrl.filteredTasks.length,
      'composerDraftLen': ctrl.selectedIdentityKey != null ? ctrl.draftFor(ctrl.selectedIdentityKey!).length : 0,
      'composerSending': ctrl.selectedIdentityKey != null && ctrl.isSending(ctrl.selectedIdentityKey!),
    });

    return AppBackdrop(
      child: RightClickAsLongPress(
        child: DesktopShortcuts(
          onSearch: _focusSearch,
          onRefresh: () => ctrl.refreshSnapshot(fresh: true),
          onSection: ctrl.setSection,
          onFold: ctrl.toggleSidebarFold,
          onBack: _handleEscape,
          child: Focus(
            autofocus: true,
            child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              RepaintBoundary(
                child: DesktopTitleBar(
                  controller: ctrl,
                  searchController: _searchController,
                  searchFocusNode: _searchFocusNode,
                  onFold: ctrl.toggleSidebarFold,
                ),
              ),
              Expanded(
                child: LayoutBuilder(
                  builder: (context, constraints) {
                    // Auto-clamp sidebar width on narrow viewports (e.g. 1024x680 / 150% DPI)
                    // so main content always retains breathing room.
                    final maxAllowedSidebar = (constraints.maxWidth * 0.34).clamp(
                      DesktopLayout.minWidth,
                      DesktopLayout.maxWidth,
                    );
                    final effectiveOpenWidth = ctrl.managing ? (constraints.maxWidth*0.185).clamp(162.0,226.0) : layout.sidebarWidth.clamp(
                      DesktopLayout.minWidth,
                      maxAllowedSidebar,
                    );

                    final sidebar = RepaintBoundary(
                      child: ctrl.managing ? GatewayNav(controller:ctrl) : DesktopSidebar(
                        controller: ctrl,
                        foldListenable: _fold,
                        openWidth: effectiveOpenWidth,
                      ),
                    );

                    return Stack(
                      children: [
                        Row(
                          crossAxisAlignment: CrossAxisAlignment.stretch,
                          children: [
                            AnimatedBuilder(
                              animation: _fold,
                              child: sidebar,
                              builder: (context, child) => SizedBox(
                                width: lerpDouble(effectiveOpenWidth, DesktopLayout.foldedWidth, _fold.value)!,
                                child: child,
                              ),
                            ),
                            SizedBox(width: 1, child: layout.folded ? ColoredBox(color: hairline) : null),
                            Expanded(
                              child: RepaintBoundary(
                                child: _buildSectionBody(ctrl),
                              ),
                            ),
                          ],
                        ),
                        if (!layout.folded && !ctrl.managing)
                          AnimatedBuilder(
                            animation: _fold,
                            child: _Edge(controller: ctrl),
                            builder: (context, child) {
                              final edge = lerpDouble(effectiveOpenWidth, DesktopLayout.foldedWidth, _fold.value)!;
                              return Positioned(
                                left: edge - _Edge.hitExtent,
                                width: _Edge.hitExtent * 2 + 1,
                                top: 0,
                                bottom: 0,
                                child: IgnorePointer(ignoring: _fold.value != 0, child: child),
                              );
                            },
                          ),
                      ],
                    );
                  },
                ),
              ),
            ],
          ),
        ),
        ),
      ),
    );
  }

  Widget _buildSectionBody(WorkbenchController ctrl) {
    return switch (ctrl.section) {
      DesktopSection.tasks => _TasksWorkspace(
        controller: ctrl,
        narrowDrawerOpen: _narrowDrawerOpen,
        onToggleNarrowDrawer: () => setState(() => _narrowDrawerOpen = !_narrowDrawerOpen),
        onCloseNarrowDrawer: () => setState(() => _narrowDrawerOpen = false),
      ),
      DesktopSection.apps => AppsPathsPage(controller: ctrl),
      DesktopSection.gateway => GatewayOverview(controller:ctrl),
      DesktopSection.network => NetworkSettingsPage(controller:ctrl),
      _ => DevicesSettingsPage(key:ValueKey(ctrl.section),controller: ctrl),
    };
  }
}

/// Center reading/workbench column + collapsible right detail inspector
/// (adapted from upstream `_ChatColumns` & `AdaptiveScaffold`).
class _TasksWorkspace extends StatelessWidget {
  const _TasksWorkspace({
    required this.controller,
    required this.narrowDrawerOpen,
    required this.onToggleNarrowDrawer,
    required this.onCloseNarrowDrawer,
  });

  final WorkbenchController controller;
  final bool narrowDrawerOpen;
  final VoidCallback onToggleNarrowDrawer;
  final VoidCallback onCloseNarrowDrawer;

  static const _inspectorMinWidth = 360.0;
  static const _inspectorMaxWidth = 420.0;
  static const _centerMinForSideInspector = 460.0;

  static double _resolveInspectorWidth(double availableWidth) =>
      ((availableWidth * 0.30).clamp(_inspectorMinWidth, _inspectorMaxWidth) / 4.0).round() * 4.0;

  @override
  Widget build(BuildContext context) {
    final selected = controller.selectedTask;
    final hairline = DshSurfaces.of(context).chrome.hairline;

    return LayoutBuilder(
      builder: (context, constraints) {
        final inspectorWidth = _resolveInspectorWidth(constraints.maxWidth);
        final canFitSideInspector =
            selected != null && constraints.maxWidth >= inspectorWidth + _centerMinForSideInspector;
        final showSideInspector = canFitSideInspector && controller.inspectorOpen;
        final showOverlayInspector = selected != null && !canFitSideInspector && narrowDrawerOpen;

        return Stack(
          children: [
            Row(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                Expanded(
                  child: WorkbenchCenterPane(
                    controller: controller,
                    inspectorInlineAvailable: canFitSideInspector,
                    onOpenNarrowInspector: onToggleNarrowDrawer,
                  ),
                ),
                if (showSideInspector) ...[
                  SizedBox(width: 1, child: ColoredBox(color: hairline)),
                  SizedBox(
                    width: inspectorWidth,
                    child: TaskDetailInspector(
                      controller: controller,
                      task: selected,
                      onClose: () => controller.setInspectorOpen(false),
                    ),
                  ),
                ],
              ],
            ),
            if (showOverlayInspector) ...[
              Positioned.fill(
                child: GestureDetector(
                  onTap: onCloseNarrowDrawer,
                  child: ColoredBox(color: DshSurfaces.of(context).scrim),
                ),
              ),
              Positioned(
                top: 0,
                bottom: 0,
                right: 0,
                width: (constraints.maxWidth * 0.86).clamp(280.0, 360.0),
                child: Material(
                  color: DshSurfaces.of(context).sheet.fallbackFill,
                  elevation: 0,
                  child: DecoratedBox(
                    decoration: BoxDecoration(
                      border: Border(left: BorderSide(color: hairline, width: 0.5)),
                    ),
                    child: TaskDetailInspector(
                      controller: controller,
                      task: selected,
                      onClose: onCloseNarrowDrawer,
                    ),
                  ),
                ),
              ),
            ],
          ],
        );
      },
    );
  }
}

/// Draggable 9px sidebar resize handle centered on a 1px hairline (reused from upstream `_Edge`).
class _Edge extends StatefulWidget {
  const _Edge({required this.controller});

  static const hitExtent = 4.0;
  final WorkbenchController controller;

  @override
  State<_Edge> createState() => _EdgeState();
}

class _EdgeState extends State<_Edge> {
  bool _hover = false;
  bool _dragging = false;
  double? _dragWidth;
  bool _foldedByDrag = false;

  void _finishDrag() {
    final started = _dragWidth != null;
    _dragWidth = null;
    final folded = _foldedByDrag;
    _foldedByDrag = false;
    if (_dragging) setState(() => _dragging = false);
    if (started && !folded) widget.controller.persistSidebarWidth();
  }

  @override
  Widget build(BuildContext context) {
    final hairline = DshSurfaces.of(context).chrome.hairline;
    final active = _hover || _dragging;

    return MouseRegion(
      cursor: SystemMouseCursors.resizeColumn,
      onEnter: (_) => setState(() => _hover = true),
      onExit: (_) => setState(() => _hover = false),
      child: Semantics(
        label: '调整侧栏宽度',
        child: GestureDetector(
          behavior: HitTestBehavior.opaque,
          onHorizontalDragStart: (_) {
            _dragWidth = widget.controller.layout.sidebarWidth;
            _foldedByDrag = false;
            setState(() => _dragging = true);
          },
          onHorizontalDragUpdate: (d) {
            if (_foldedByDrag) return;
            final next = (_dragWidth ?? widget.controller.layout.sidebarWidth) + d.delta.dx;
            _dragWidth = next;
            if (next < DesktopLayout.minWidth - 56) {
              _foldedByDrag = true;
              _dragWidth = null;
              setState(() {
                _dragging = false;
                _hover = false;
              });
              widget.controller.persistSidebarWidth();
              widget.controller.setSidebarFolded(true);
              return;
            }
            widget.controller.resizeSidebar(next);
          },
          onHorizontalDragEnd: (_) => _finishDrag(),
          onHorizontalDragCancel: _finishDrag,
          onDoubleTap: () => widget.controller.setSidebarFolded(true),
          child: Center(
            child: SizedBox(
              width: 1,
              height: double.infinity,
              child: ColoredBox(color: active ? desktopFocusRing(context) : hairline),
            ),
          ),
        ),
      ),
    );
  }
}
