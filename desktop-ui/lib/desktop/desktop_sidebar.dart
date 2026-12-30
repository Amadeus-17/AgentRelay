// Adapted from https://github.com/ccch1mneyyy/dsh-Go (commit 8d197d8a9f0f77bdcaf953cc5c05e514425a1032)
// Source: app/lib/desktop/ui/desktop_sidebar.dart, app/lib/ui/shell/drawer/drawer_filter_bar.dart,
// and app/lib/ui/shell/drawer/session_tile.dart (GNU AGPL-3.0 in desktop-ui/LICENSE).
// Modified 2026-12-29 (Round 2) for AgentRelay Desktop UI:
// - Restored upstream transparent sidebar hierarchy sitting directly on AppBackdrop
// - Removed redundant top brand header block so navigation starts immediately on the upstream grid
// - Original colorful geometric AssistantMiniIcon glyphs on assistant filter pills (全部 / Codex / Claude / Antigravity)
// - Upstream 44px single-line SessionTile rows (15px title + right semantic dot; full metadata in hover Tooltip
//   and right TaskDetailInspector; subtle micro-tag ONLY when multiple displayed rows share the same title/ID)
// - Preserved animated 68px fold rail, gliding AnimatedPositioned nav highlight, and bottom status dock.

import 'dart:ui' show lerpDouble;

import 'package:flutter/material.dart';

import '../models/workbench_models.dart';
import '../state/workbench_controller.dart';
import '../state/workbench_semantics.dart';
import '../theme/theme.dart';
import '../views/brand_mark.dart';
import 'desktop_bits.dart';
import 'desktop_layout_state.dart';
import 'desktop_title_bar.dart';

class DesktopSidebar extends StatelessWidget {
  const DesktopSidebar({
    super.key,
    required this.controller,
    required this.foldListenable,
    required this.openWidth,
  });

  final WorkbenchController controller;
  final Animation<double> foldListenable;
  final double openWidth;

  static const iconCentre = DesktopTitleBar.foldKeyCentre;
  static const edge = 10.0;

  @override
  Widget build(BuildContext context) {
    final taskPane = RepaintBoundary(
      child: ClipRect(
        child: OverflowBox(
          alignment: Alignment.topLeft,
          minWidth: openWidth,
          maxWidth: openWidth,
          child: _SidebarTaskZone(controller: controller),
        ),
      ),
    );

    // Sits directly over AppBackdrop without an opaque box, matching upstream DesktopSidebar.
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        const SizedBox(height: 4),
        _Nav(controller: controller, fold: foldListenable),
        const SizedBox(height: 10),
        const _SidebarDivider(),
        const SizedBox(height: 10),
        Expanded(
          child: AnimatedBuilder(
            animation: foldListenable,
            child: taskPane,
            builder: (context, child) {
              final f = foldListenable.value;
              final words = (1 - f * 1.8).clamp(0.0, 1.0);
              final showList = words > 0;
              return Stack(
                children: [
                  Positioned.fill(
                    child: Offstage(
                      offstage: !showList,
                      child: TickerMode(
                        enabled: showList,
                        child: IgnorePointer(
                          ignoring: f > 0,
                          child: Opacity(opacity: words, child: child),
                        ),
                      ),
                    ),
                  ),
                  if (f > 0.5)
                    Positioned(
                      top: 0,
                      left: iconCentre - DesktopKey.defaultSize / 2,
                      child: Opacity(
                        opacity: ((f - 0.5) * 2).clamp(0.0, 1.0),
                        child: DesktopKey(
                          icon: AppIcons.refresh,
                          tooltip: '刷新任务  ${commandKeys('R')}',
                          onPressed: () => controller.refreshSnapshot(fresh: true),
                        ),
                      ),
                    ),
                ],
              );
            },
          ),
        ),
        const _SidebarDivider(),
        _Foot(controller: controller, fold: foldListenable),
      ],
    );
  }
}

/// Top navigation with upstream DSH Go gliding selection highlight and quiet grey right counts.
class _Nav extends StatelessWidget {
  const _Nav({required this.controller, required this.fold});

  final WorkbenchController controller;
  final Animation<double> fold;

  static const _row = 36.0;
  static const _gap = 2.0;

  @override
  Widget build(BuildContext context) {
    final needsMe = controller.needsMeCount;

    final items = [
      (DesktopSection.gateway, Icons.arrow_back_rounded, '返回网关', null),
      (DesktopSection.tasks, AppIcons.tasks, '任务工作台', needsMe > 0 ? '$needsMe' : null),
      (DesktopSection.apps, AppIcons.apps, '应用与路径', null),
    ];
    final index = items.indexWhere((item) => item.$1 == controller.section).clamp(0, items.length - 1);
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final dark = theme.brightness == Brightness.dark;

    String shortcutFor(DesktopSection s) => switch (s) {
      DesktopSection.tasks => commandKeys('1'),
      DesktopSection.apps => commandKeys('2'),
      DesktopSection.devices => commandKeys('3'),
      _ => commandKeys('0'),
    };

    return SizedBox(
      height: items.length * (_row + _gap) - _gap,
      child: Stack(
        children: [
          AnimatedPositioned(
            duration: AppMotion.of(context, AppMotion.emphasized),
            curve: AppMotion.glide,
            top: index * (_row + _gap),
            left: DesktopSidebar.edge,
            right: DesktopSidebar.edge,
            height: _row,
            child: DecoratedBox(
              decoration: BoxDecoration(
                color: sessionSelectionColor(context),
                borderRadius: AppShape.radiusSm,
                border: Border.all(
                  color: scheme.primary.withValues(alpha: dark ? 0.22 : 0.14),
                  width: 0.5,
                ),
              ),
            ),
          ),
          for (var i = 0; i < items.length; i++)
            Positioned(
              top: i * (_row + _gap),
              left: DesktopSidebar.edge,
              right: DesktopSidebar.edge,
              height: _row,
              child: _NavRow(
                key: ValueKey('nav-section-${items[i].$1.name}'),
                icon: items[i].$2,
                label: items[i].$3,
                count: items[i].$4,
                keys: shortcutFor(items[i].$1),
                selected: items[i].$1 == controller.section,
                fold: fold,
                onTap: () {
                  if (items[i].$1 == DesktopSection.tasks && controller.section == DesktopSection.tasks) {
                    controller.clearSelection();
                  } else {
                    controller.setSection(items[i].$1);
                  }
                },
              ),
            ),
        ],
      ),
    );
  }
}

class _NavRow extends StatelessWidget {
  const _NavRow({
    super.key,
    required this.icon,
    required this.label,
    required this.count,
    required this.keys,
    required this.selected,
    required this.fold,
    required this.onTap,
  });

  final IconData icon;
  final String label;
  final String? count;
  final String keys;
  final bool selected;
  final Animation<double> fold;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context), colors = DshColors.of(context);
    final iconLeft = DesktopSidebar.iconCentre - DesktopSidebar.edge - 9;
    final labelRow = Row(
      children: [
        Expanded(
          child: Text(
            label,
            maxLines: 1,
            overflow: TextOverflow.clip,
            softWrap: false,
            style: theme.textTheme.bodyMedium?.copyWith(
              fontSize: 14,
              fontWeight: selected ? FontWeight.w600 : FontWeight.w500,
              color: selected ? theme.colorScheme.onSurface : theme.colorScheme.onSurfaceVariant,
            ),
          ),
        ),
        if (count case final c?)
          Text(
            c,
            style: AppType.tabular(theme.textTheme.labelSmall!.copyWith(color: colors.textTertiary, fontSize: 12)),
          ),
      ],
    );

    final row = DesktopHover(
      onTap: onTap,
      selected: selected,
      semanticLabel: label,
      child: Stack(
        children: [
          Positioned(
            left: iconLeft,
            top: 0,
            bottom: 0,
            child: Icon(icon, size: 18, color: selected ? theme.colorScheme.onSurface : colors.textTertiary),
          ),
          Positioned(
            left: iconLeft + 18 + 12,
            right: 12,
            top: 0,
            bottom: 0,
            child: AnimatedBuilder(
              animation: fold,
              child: labelRow,
              builder: (context, child) {
                final words = (1 - fold.value * 1.8).clamp(0.0, 1.0);
                return Offstage(
                  offstage: words <= 0,
                  child: Opacity(opacity: words, child: child),
                );
              },
            ),
          ),
        ],
      ),
    );

    return AnimatedBuilder(
      animation: fold,
      child: row,
      builder: (context, child) {
        final words = (1 - fold.value * 1.8).clamp(0.0, 1.0);
        return Tooltip(
          message: words < 0.5 ? '$label  $keys' : '',
          waitDuration: const Duration(milliseconds: 400),
          preferBelow: false,
          child: child,
        );
      },
    );
  }
}

/// Assistant switcher pills, "最近" header row, frosted status filter pills,
/// and single-line date-grouped session rows matching upstream DSH Go.
class _SidebarTaskZone extends StatelessWidget {
  const _SidebarTaskZone({required this.controller});

  final WorkbenchController controller;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final colors = DshColors.of(context);
    final filtered = controller.filteredTasks;
    final buckets = groupTasksForSidebar(filtered);

    // Detect duplicate titles or IDs across displayed rows so we add a super-subtle
    // single-word runtime tag ONLY when disambiguation is genuinely needed (e.g. Windows vs WSL).
    final titleCounts = <String, int>{};
    final idCounts = <String, int>{};
    for (final t in filtered) {
      final normTitle = sanitizePlainText(t.title, '未命名对话').trim();
      titleCounts[normTitle] = (titleCounts[normTitle] ?? 0) + 1;
      idCounts[t.id] = (idCounts[t.id] ?? 0) + 1;
    }

    final hasActiveFilter =
        controller.searchQuery.isNotEmpty ||
        controller.agentFilter != null ||
        controller.statusFilter != TaskListFilter.all;

    // Order matches upstream DSH Go pills cleanly: 全部, Claude, Codex, Antigravity
    const orderedAgents = [
      WorkbenchAgent.claude,
      WorkbenchAgent.codex,
      WorkbenchAgent.antigravity,
    ];

    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        // Compact assistant switcher pills (adapted directly from upstream DesktopAgentSwitcher).
        Padding(
          padding: const EdgeInsets.fromLTRB(DesktopSidebar.edge, 0, DesktopSidebar.edge, 10),
          child: Wrap(
            spacing: 5,
            runSpacing: 5,
            children: [
              _AgentPill(
                key: const ValueKey('sidebar-agent-all'),
                agent: null,
                label: '全部',
                tooltip: '显示全部助手会话',
                selected: controller.agentFilter == null,
                onTap: () => controller.selectAgentFilterExplicit(null),
              ),
              for (final agent in orderedAgents)
                _AgentPill(
                  key: ValueKey('sidebar-agent-${agent.wire}'),
                  agent: agent,
                  label: agent.label,
                  tooltip: _agentTooltip(controller, agent),
                  selected: controller.agentFilter == agent,
                  dotColor: _agentStatusDot(context, controller, agent),
                  onTap: () => controller.selectAgentFilterExplicit(agent),
                ),
            ],
          ),
        ),
        const _SidebarDivider(),
        const SizedBox(height: 8),
        // Upstream "最近" header row with subtle right-aligned mini icon controls.
        Padding(
          padding: const EdgeInsets.only(left: 20, right: DesktopSidebar.edge),
          child: Row(
            children: [
              Expanded(
                child: Text(
                  '最近',
                  style: theme.textTheme.labelMedium?.copyWith(
                    color: colors.textTertiary,
                    fontWeight: FontWeight.w500,
                    fontSize: 12,
                  ),
                ),
              ),
              if (hasActiveFilter) ...[
                DesktopKey(
                  key: const ValueKey('sidebar-reset-filters'),
                  icon: AppIcons.reset,
                  tooltip: '重置筛选条件',
                  onPressed: () {
                    controller.setSearchQuery('');
                    controller.selectAgentFilterExplicit(null);
                    controller.setStatusFilter(TaskListFilter.all);
                  },
                ),
                const SizedBox(width: 2),
              ],
              DesktopKey(
                key: const ValueKey('sidebar-recent-refresh'),
                icon: AppIcons.refresh,
                tooltip: '刷新会话列表  ${commandKeys('R')}',
                onPressed: controller.refreshingSnapshot ? null : () => controller.refreshSnapshot(fresh: true),
              ),
            ],
          ),
        ),
        const SizedBox(height: 6),
        // Frosted status filter pills (matching upstream DrawerFilterBar: 全部 / 运行中 / 待确认 / 已完成).
        SingleChildScrollView(
          scrollDirection: Axis.horizontal,
          padding: const EdgeInsets.fromLTRB(DesktopSidebar.edge, 0, DesktopSidebar.edge, 6),
          child: Row(
            children: [
              _StatusFilterChip(
                key: const ValueKey('sidebar-filter-all'),
                label: '全部',
                selected: controller.statusFilter == TaskListFilter.all,
                onTap: () => controller.setStatusFilter(TaskListFilter.all),
              ),
              const SizedBox(width: 4),
              _StatusFilterChip(
                key: const ValueKey('sidebar-filter-running'),
                label: '运行中',
                selected: controller.statusFilter == TaskListFilter.running,
                onTap: () => controller.setStatusFilter(TaskListFilter.running),
              ),
              const SizedBox(width: 4),
              _StatusFilterChip(
                key: const ValueKey('sidebar-filter-needsMe'),
                label: controller.needsMeCount > 0 ? '待确认 ${controller.needsMeCount}' : '待确认',
                selected: controller.statusFilter == TaskListFilter.needsMe,
                onTap: () => controller.setStatusFilter(TaskListFilter.needsMe),
              ),
              const SizedBox(width: 4),
              _StatusFilterChip(
                key: const ValueKey('sidebar-filter-completed'),
                label: '已完成',
                selected: controller.statusFilter == TaskListFilter.completed,
                onTap: () => controller.setStatusFilter(TaskListFilter.completed),
              ),
            ],
          ),
        ),
        // Date-grouped single-line session rows (需我处理 / 今天 / 昨天 / 本周 / 更早).
        Expanded(
          child: controller.loadingSnapshot && controller.snapshot == null
              ? Center(
                  child: SizedBox.square(
                    dimension: 20,
                    child: CircularProgressIndicator(strokeWidth: 2, color: theme.colorScheme.primary),
                  ),
                )
              : buckets.isEmpty
              ? Center(
                  child: Padding(
                    padding: const EdgeInsets.symmetric(horizontal: 20),
                    child: Column(
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        Icon(
                          controller.gatewayOnline ? AppIcons.tasks : AppIcons.offline,
                          size: 24,
                          color: colors.textDisabled,
                        ),
                        const SizedBox(height: 8),
                        Text(
                          controller.gatewayOnline ? '当前筛选下没有会话' : '本机网关离线',
                          textAlign: TextAlign.center,
                          style: theme.textTheme.bodySmall?.copyWith(color: colors.textTertiary),
                        ),
                        if (hasActiveFilter) ...[
                          const SizedBox(height: 8),
                          TextButton(
                            onPressed: () {
                              controller.setSearchQuery('');
                              controller.selectAgentFilterExplicit(null);
                              controller.setStatusFilter(TaskListFilter.all);
                            },
                            child: const Text('重置筛选'),
                          ),
                        ],
                      ],
                    ),
                  ),
                )
              : ListView.builder(
                  padding: const EdgeInsets.fromLTRB(DesktopSidebar.edge, 2, DesktopSidebar.edge, 12),
                  itemCount: _flattenedCount(buckets),
                  itemBuilder: (context, index) => _buildFlattenedItem(
                    context,
                    buckets,
                    index,
                    titleCounts: titleCounts,
                    idCounts: idCounts,
                  ),
                ),
        ),
      ],
    );
  }

  int _flattenedCount(List<RecencyBucket> buckets) {
    var total = 0;
    for (final b in buckets) {
      total += 1 + b.tasks.length;
    }
    return total;
  }

  Widget _buildFlattenedItem(
    BuildContext context,
    List<RecencyBucket> buckets,
    int index, {
    required Map<String, int> titleCounts,
    required Map<String, int> idCounts,
  }) {
    var cursor = 0;
    for (final b in buckets) {
      if (index == cursor) {
        return Padding(
          padding: EdgeInsets.fromLTRB(10, cursor == 0 ? 8 : 16, 10, 5),
          child: Text(
            b.label,
            style: AppType.eyebrow(color: DshColors.of(context).textTertiary),
          ),
        );
      }
      cursor += 1;
      if (index < cursor + b.tasks.length) {
        final task = b.tasks[index - cursor];
        final normTitle = sanitizePlainText(task.title, '未命名对话').trim();
        final needsRuntimeTag = (titleCounts[normTitle] ?? 0) > 1 || (idCounts[task.id] ?? 0) > 1;
        return _SidebarTaskRow(
          key: ValueKey('sidebar-task-${task.identityKey}'),
          task: task,
          selected: controller.section == DesktopSection.tasks && controller.selectedIdentityKey == task.identityKey,
          showRuntimeMicroTag: needsRuntimeTag,
          onTap: () => controller.selectTask(task),
        );
      }
      cursor += b.tasks.length;
    }
    return const SizedBox.shrink();
  }

  Color? _agentStatusDot(BuildContext context, WorkbenchController ctrl, WorkbenchAgent agent) {
    final tasks = ctrl.snapshot?.tasks ?? const <WorkbenchTaskItem>[];
    final mine = tasks.where((t) => t.agent == agent);
    if (mine.any((t) => resolveEffectiveTaskGroup(t) == WorkbenchTaskGroup.needsMe)) {
      return DshColors.of(context).warning;
    }
    if (mine.any((t) => resolveEffectiveTaskGroup(t) == WorkbenchTaskGroup.running)) {
      return Theme.of(context).colorScheme.primary;
    }
    return null;
  }

  String _agentTooltip(WorkbenchController ctrl, WorkbenchAgent agent) {
    final providers = ctrl.snapshot?.providers ?? const <WorkbenchProviderSummary>[];
    for (final p in providers) {
      if (p.agent == agent) {
        final m = formatProviderMetrics(p, gatewayOnline: ctrl.gatewayOnline);
        final status = p.needsMeCount > 0
            ? '待处理 ${m.needsMeText}'
            : m.totalActive > 0
            ? '运行 ${m.runningText}${m.runningSubText ?? ''}'
            : m.isUnverified
            ? '待核实'
            : '空闲';
        return '${p.label} · ${p.statusLabel} · $status';
      }
    }
    return '仅查看 ${agent.label} 会话';
  }
}

/// Exact adaptation of upstream `_DesktopAgentPill` in `desktop_sidebar.dart`.
class _AgentPill extends StatelessWidget {
  const _AgentPill({
    super.key,
    required this.agent,
    required this.label,
    required this.tooltip,
    required this.selected,
    required this.onTap,
    this.dotColor,
  });

  final WorkbenchAgent? agent;
  final String label;
  final String tooltip;
  final bool selected;
  final VoidCallback onTap;
  final Color? dotColor;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final dark = theme.brightness == Brightness.dark;
    final surfaces = DshSurfaces.of(context);
    final pillSurface = surfaces.pill.fill;
    final hairline = surfaces.pill.hairline;
    final ink = selected ? scheme.surface : scheme.onSurface.withValues(alpha: dark ? 0.84 : 0.78);
    final rest = selected
        ? scheme.onSurface
        : Color.alphaBlend(scheme.primary.withValues(alpha: dark ? 0.055 : 0.035), pillSurface);
    final border = selected
        ? BorderSide(color: scheme.onSurface.withValues(alpha: dark ? 0.16 : 0.08), width: 0.5)
        : BorderSide(
            color: Color.alphaBlend(scheme.primary.withValues(alpha: dark ? 0.16 : 0.12), hairline),
            width: 0.5,
          );
    final hoverBorder = selected
        ? border
        : BorderSide(
            color: Color.alphaBlend(scheme.primary.withValues(alpha: dark ? 0.32 : 0.26), hairline),
            width: 0.5,
          );

    return Tooltip(
      message: tooltip,
      waitDuration: const Duration(milliseconds: 500),
      child: DesktopHover(
        onTap: onTap,
        selected: selected,
        semanticLabel: label,
        borderRadius: BorderRadius.circular(999),
        rest: rest,
        border: border,
        hoverBorder: hoverBorder,
        duration: const Duration(milliseconds: 120),
        child: SizedBox(
          height: 27,
          child: Padding(
            padding: const EdgeInsets.symmetric(horizontal: 9.5),
            child: Row(
              mainAxisSize: MainAxisSize.min,
              children: [
                AssistantMiniIcon(
                  agent: agent,
                  size: 13.5,
                  overrideColor: agent == null && selected ? scheme.surface : null,
                ),
                const SizedBox(width: 5),
                Text(
                  label,
                  maxLines: 1,
                  softWrap: false,
                  style: theme.textTheme.labelMedium?.copyWith(
                    fontSize: 12,
                    height: 1.1,
                    letterSpacing: 0.1,
                    fontWeight: selected ? FontWeight.w600 : FontWeight.w500,
                    color: ink,
                  ),
                ),
                if (dotColor != null) ...[
                  const SizedBox(width: 5),
                  StatusDot(color: selected ? scheme.surface : dotColor!, size: 6),
                ],
              ],
            ),
          ),
        ),
      ),
    );
  }
}

/// Exact adaptation of upstream `_DesktopFilterChip` in `drawer_filter_bar.dart`.
class _StatusFilterChip extends StatelessWidget {
  const _StatusFilterChip({
    super.key,
    required this.label,
    required this.selected,
    required this.onTap,
  });

  final String label;
  final bool selected;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final dark = theme.brightness == Brightness.dark;
    final surfaces = DshSurfaces.of(context);
    final hairline = surfaces.card.hairline;
    final rest = selected
        ? scheme.onSurface
        : surfaces.pill.fill.withValues(alpha: dark ? 0.055 : 0.48);
    final border = selected ? BorderSide(color: scheme.onSurface, width: 0.5) : BorderSide(color: hairline, width: 0.5);
    final hoverBorder = BorderSide(color: scheme.onSurface.withValues(alpha: dark ? 0.16 : 0.13), width: 0.5);

    return DesktopHover(
      onTap: onTap,
      selected: selected,
      semanticLabel: label,
      borderRadius: BorderRadius.circular(999),
      rest: rest,
      border: border,
      hoverBorder: hoverBorder,
      duration: const Duration(milliseconds: 120),
      child: SizedBox(
        height: 26,
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 8.5),
          child: Center(
            widthFactor: 1,
            child: Text(
              label,
              maxLines: 1,
              softWrap: false,
              style: theme.textTheme.labelMedium?.copyWith(
                fontSize: 12,
                height: 1.1,
                fontWeight: selected ? FontWeight.w600 : FontWeight.w500,
                color: selected ? scheme.surface : scheme.onSurfaceVariant,
              ),
            ),
          ),
        ),
      ),
    );
  }
}

/// Upstream-faithful single-line 44px session row (adapted from `SessionTile` in `session_tile.dart`).
/// Project, workspace, waitReason, and timestamp live cleanly in the hover Tooltip & Right Inspector.
class _SidebarTaskRow extends StatelessWidget {
  const _SidebarTaskRow({
    super.key,
    required this.task,
    required this.selected,
    required this.showRuntimeMicroTag,
    required this.onTap,
  });

  final WorkbenchTaskItem task;
  final bool selected;
  final bool showRuntimeMicroTag;
  final VoidCallback onTap;

  static const _rowHeight = 44.0;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final colors = DshColors.of(context);
    final dark = theme.brightness == Brightness.dark;
    final meta = getStateDisplayMeta(task.rawState, fallbackLabel: task.stateLabel);
    final dotColor = toneColor(context, meta.tone);
    final copy = buildDeduplicatedTaskCopy(
      latestStep: task.latestStep,
      summary: task.summary,
      waitReason: task.waitReason,
      pendingApprovals: task.pendingApprovals,
      pendingQuestions: task.pendingQuestions,
    );
    final title = sanitizePlainText(task.title, '未命名对话');
    final showDot = task.state != WorkbenchTaskState.unknown && task.state != WorkbenchTaskState.completed;
    final microTag = showRuntimeMicroTag ? _compactRuntimeTag(task) : null;

    // Rich hover tooltip preserves every detail (assistant, runtime, project, status, time, waitReason).
    final metaParts = <String>[
      task.agent.label,
      if (sanitizePlainText(task.runtimeLabel).trim().isNotEmpty) sanitizePlainText(task.runtimeLabel).trim(),
      if (sanitizePlainText(task.project).trim().isNotEmpty) sanitizePlainText(task.project).trim(),
      meta.label,
      formatRelativeTime(task.updatedAt ?? task.lastActivityAt),
    ];
    final tooltipLines = <String>[
      title,
      metaParts.join(' · '),
      if (copy.waitLine.isNotEmpty) copy.waitLine,
    ];

    final selectedBorder = selected
        ? BorderSide(color: scheme.primary.withValues(alpha: dark ? 0.22 : 0.14), width: 0.5)
        : null;

    return Tooltip(
      message: tooltipLines.join('\n'),
      waitDuration: const Duration(milliseconds: 500),
      child: DesktopHover(
        onTap: onTap,
        selected: selected,
        semanticLabel: '$title ${meta.label}${microTag != null ? ' $microTag' : ''}',
        borderRadius: BorderRadius.circular(12),
        rest: selected ? sessionSelectionColor(context) : Colors.transparent,
        border: selectedBorder,
        child: SizedBox(
          height: _rowHeight,
          child: Padding(
            padding: const EdgeInsets.symmetric(horizontal: 10),
            child: Row(
              children: [
                Expanded(
                  child: Text(
                    title,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: theme.textTheme.bodyLarge?.copyWith(
                      fontSize: 15,
                      height: 1.4,
                      fontWeight: selected ? FontWeight.w600 : FontWeight.w400,
                      color: scheme.onSurface,
                    ),
                  ),
                ),
                if (microTag != null) ...[
                  const SizedBox(width: 6),
                  DecoratedBox(
                    decoration: BoxDecoration(
                      color: desktopWell(context),
                      borderRadius: BorderRadius.circular(5),
                    ),
                    child: Padding(
                      padding: const EdgeInsets.symmetric(horizontal: 5, vertical: 1.5),
                      child: Text(
                        microTag,
                        maxLines: 1,
                        style: theme.textTheme.labelSmall?.copyWith(
                          fontSize: 10,
                          height: 1.1,
                          fontWeight: FontWeight.w500,
                          color: colors.textTertiary,
                        ),
                      ),
                    ),
                  ),
                ],
                if (showDot) ...[
                  const SizedBox(width: 8),
                  StatusDot(color: dotColor, size: 7),
                ],
              ],
            ),
          ),
        ),
      ),
    );
  }

  static String? _compactRuntimeTag(WorkbenchTaskItem task) {
    final rt = sanitizePlainText(task.runtimeLabel).trim();
    final scope = sanitizePlainText(task.scope).trim();
    final raw = rt.isNotEmpty ? rt : scope;
    if (raw.isEmpty) return null;
    final lower = raw.toLowerCase();
    if (lower.contains('wsl') || lower.contains('ubuntu') || lower.contains('debian') || lower.contains('linux')) {
      return 'WSL';
    }
    if (lower.contains('windows') || lower.contains('native') || lower.contains('本机')) {
      return '本机';
    }
    return raw.length <= 6 ? raw : raw.substring(0, 6);
  }
}

class _SidebarDivider extends StatelessWidget {
  const _SidebarDivider();

  @override
  Widget build(BuildContext context) {
    final hairline = DshSurfaces.of(context).card.hairline;
    return Padding(
      padding: const EdgeInsets.symmetric(horizontal: DesktopSidebar.edge),
      child: SizedBox(height: 0.5, child: ColoredBox(color: hairline)),
    );
  }
}

/// Bottom local-computer status dock adapted directly from upstream `_Foot` in `desktop_sidebar.dart`.
class _Foot extends StatelessWidget {
  const _Foot({required this.controller, required this.fold});

  final WorkbenchController controller;
  final Animation<double> fold;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final colors = DshColors.of(context);
    final gw = controller.snapshot?.gateway;
    final online = controller.gatewayOnline;
    final devCount = controller.onlineDevicesCount;
    final hostName = sanitizePlainText(gw?.hostname, '本机网关');
    final line = !online
        ? '网关已离线'
        : devCount > 0
        ? '$devCount 台移动设备在线'
        : '本地独立运行中';
    final dotColor = online ? colors.success : colors.danger;

    final dotLeft = DesktopSidebar.iconCentre - DesktopSidebar.edge - 4;
    final foldedKeyLeft = DesktopSidebar.iconCentre - DesktopSidebar.edge - DesktopKey.defaultSize / 2;

    final labels = Column(
      mainAxisAlignment: MainAxisAlignment.center,
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text(
          hostName,
          maxLines: 1,
          overflow: TextOverflow.ellipsis,
          softWrap: false,
          style: theme.textTheme.bodyMedium?.copyWith(fontSize: 13.5, fontWeight: FontWeight.w500),
        ),
        Text(
          line,
          maxLines: 1,
          softWrap: false,
          overflow: TextOverflow.ellipsis,
          style: AppType.tabular(theme.textTheme.labelSmall!.copyWith(color: colors.textTertiary, fontSize: 11)),
        ),
      ],
    );

    final appsKey = DesktopKey(
      key: const ValueKey('sidebar-foot-apps'),
      icon: AppIcons.apps,
      tooltip: '应用与路径  ${commandKeys('2')}',
      active: controller.section == DesktopSection.apps,
      onPressed: () => controller.setSection(DesktopSection.apps),
    );
    final devicesKey = DesktopKey(
      key: const ValueKey('sidebar-foot-devices'),
      icon: AppIcons.settings,
      tooltip: '设备管理  ${commandKeys('3')}',
      active: controller.section == DesktopSection.devices,
      onPressed: () => controller.setSection(DesktopSection.devices),
    );

    return Padding(
      padding: const EdgeInsets.fromLTRB(DesktopSidebar.edge, 8, DesktopSidebar.edge, 10),
      child: AnimatedBuilder(
        animation: fold,
        builder: (context, _) {
          final words = (1 - fold.value * 1.8).clamp(0.0, 1.0);
          final open = words > 0;
          return SizedBox(
            height: lerpDouble(44, 44 + 2 * (4 + DesktopKey.defaultSize), 1 - words)!,
            child: Stack(
              children: [
                Positioned(
                  left: 0,
                  right: open ? DesktopKey.defaultSize * 2 + 8 : 0,
                  top: 0,
                  height: 44,
                  child: Tooltip(
                    message: open ? 'AgentRelay 本机网关 · $hostName' : 'AgentRelay · $hostName · $line',
                    child: DesktopHover(
                      onTap: () => controller.setSection(DesktopSection.devices),
                      semanticLabel: '$hostName，$line',
                      child: Stack(
                        children: [
                          Positioned(left: dotLeft, top: 18, child: StatusDot(color: dotColor, size: 8)),
                          Positioned(
                            left: dotLeft + 8 + 14,
                            right: 6,
                            top: 0,
                            bottom: 0,
                            child: Offstage(
                              offstage: !open,
                              child: Opacity(opacity: words, child: labels),
                            ),
                          ),
                        ],
                      ),
                    ),
                  ),
                ),
                Positioned(
                  left: open ? null : foldedKeyLeft,
                  right: open ? DesktopKey.defaultSize + 4 : null,
                  top: open ? (44 - DesktopKey.defaultSize) / 2 : 44 + 4,
                  child: appsKey,
                ),
                Positioned(
                  left: open ? null : foldedKeyLeft,
                  right: open ? 0 : null,
                  top: open ? (44 - DesktopKey.defaultSize) / 2 : 44 + 4 + DesktopKey.defaultSize + 4,
                  child: devicesKey,
                ),
              ],
            ),
          );
        },
      ),
    );
  }
}
