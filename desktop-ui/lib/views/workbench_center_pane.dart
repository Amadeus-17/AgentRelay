// Center reading / workbench pane — pixel-faithful to upstream DSH Go Desktop UI:
// - Selected task: compact shrink-wrapped floating chrome-glass title pill (ChatHeader pattern)
//   + floating circular glass action buttons + open reading canvas (720px maxWidth, UserBubble +
//   unboxed assistant prose directly on the atmospheric backdrop, zero duplicate bottom bar!).
// - Home overview (no selection): serene centered 720px editorial layout matching upstream AgentsPage
//   with floating top-right refresh button, one grouped 3-assistant card, and grouped task lists.

import 'package:flutter/material.dart';
import 'package:flutter/rendering.dart';
import 'package:flutter/scheduler.dart';

import '../desktop/desktop_bits.dart';
import '../desktop/desktop_layout_state.dart';
import '../models/workbench_models.dart';
import '../state/workbench_controller.dart';
import '../state/workbench_semantics.dart';
import '../theme/theme.dart';
import 'brand_mark.dart';
import 'floating_composer.dart';
import 'reply_markdown.dart';
import 'task_progress_bar.dart';

class WorkbenchCenterPane extends StatelessWidget {
  const WorkbenchCenterPane({
    super.key,
    required this.controller,
    required this.inspectorInlineAvailable,
    required this.onOpenNarrowInspector,
  });

  final WorkbenchController controller;
  final bool inspectorInlineAvailable;
  final VoidCallback onOpenNarrowInspector;

  @override
  Widget build(BuildContext context) {
    final selected = controller.selectedTask;
    if (selected != null) {
      return _TaskReadingView(
        controller: controller,
        task: selected,
        inspectorInlineAvailable: inspectorInlineAvailable,
        onOpenNarrowInspector: onOpenNarrowInspector,
      );
    }
    return _WorkbenchOverview(controller: controller);
  }
}

/// Serene centered 720px editorial overview matching upstream DSH Go page rhythm.
class _WorkbenchOverview extends StatelessWidget {
  const _WorkbenchOverview({required this.controller});

  final WorkbenchController controller;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final colors = DshColors.of(context);
    final snapshot = controller.snapshot;
    final alert = controller.partialAlert;
    final providers = snapshot?.providers ?? const <WorkbenchProviderSummary>[];
    final filtered = controller.filteredTasks;

    final needsMe = filtered.where((t) => resolveEffectiveTaskGroup(t) == WorkbenchTaskGroup.needsMe).toList();
    final running = filtered.where((t) => resolveEffectiveTaskGroup(t) == WorkbenchTaskGroup.running).toList();
    final recent = filtered
        .where(
          (t) =>
              resolveEffectiveTaskGroup(t) != WorkbenchTaskGroup.needsMe &&
              resolveEffectiveTaskGroup(t) != WorkbenchTaskGroup.running,
        )
        .take(10)
        .toList();

    final onlineProviders = providers.where((p) => p.status == 'online' || p.status == 'ready').length;
    final summaryParts = <String>[
      if (!controller.gatewayOnline) '网关离线' else '$onlineProviders / ${providers.length} 个助手在线',
      if (controller.needsMeCount > 0) '${controller.needsMeCount} 项待处理',
      if (controller.runningCount > 0) '${controller.runningCount} 项运行中',
    ];

    return Stack(
      children: [
        LayoutBuilder(
          builder: (context, constraints) {
            final hPad = ((constraints.maxWidth - AppSpace.readingWidth) / 2).clamp(24.0, double.infinity);
            return SingleChildScrollView(
              key: const ValueKey('workbench-overview-scroll'),
              padding: EdgeInsets.fromLTRB(hPad, 44, hPad, 36),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  Text('多助手总览', style: theme.textTheme.headlineLarge),
                  const SizedBox(height: 5),
                  Text(
                    summaryParts.isEmpty ? '统一查看 Codex、Claude 与 Antigravity 的进展与最新回复' : summaryParts.join(' · '),
                    style: theme.textTheme.bodyMedium?.copyWith(color: colors.textTertiary, fontSize: 13.5),
                  ),
                  const SizedBox(height: 22),
                  if (alert.hasIssues) ...[
                    _PartialAlertBanner(
                      alert: alert,
                      onStartGateway: controller.startGateway,
                      onOpenApps: () => controller.setSection(DesktopSection.apps),
                    ),
                    const SizedBox(height: 20),
                  ],
                  if (providers.isNotEmpty) ...[
                    _GroupedSurfaceCard(
                      children: [
                        for (var i = 0; i < providers.length; i++) ...[
                          if (i > 0) const _CardHairline(indent: 64),
                          _ProviderOverviewRow(
                            provider: providers[i],
                            gatewayOnline: controller.gatewayOnline,
                            selected: controller.agentFilter == providers[i].agent,
                            onTap: () => controller.setAgentFilter(providers[i].agent),
                          ),
                        ],
                      ],
                    ),
                    const SizedBox(height: 24),
                  ],
                  if (needsMe.isNotEmpty) ...[
                    _OverviewGroupEyebrow(title: '需要你处理', count: needsMe.length, dotColor: colors.danger),
                    const SizedBox(height: 8),
                    _GroupedSurfaceCard(
                      children: [
                        for (var i = 0; i < needsMe.length; i++) ...[
                          if (i > 0) const _CardHairline(indent: 16),
                          _OverviewTaskRow(task: needsMe[i], onTap: () => controller.selectTask(needsMe[i])),
                        ],
                      ],
                    ),
                    const SizedBox(height: 22),
                  ],
                  if (running.isNotEmpty) ...[
                    _OverviewGroupEyebrow(title: '正在运行', count: running.length, dotColor: scheme.primary),
                    const SizedBox(height: 8),
                    _GroupedSurfaceCard(
                      children: [
                        for (var i = 0; i < running.length; i++) ...[
                          if (i > 0) const _CardHairline(indent: 16),
                          _OverviewTaskRow(task: running[i], onTap: () => controller.selectTask(running[i])),
                        ],
                      ],
                    ),
                    const SizedBox(height: 22),
                  ],
                  if (recent.isNotEmpty) ...[
                    _OverviewGroupEyebrow(title: '近期会话', count: recent.length, dotColor: colors.textTertiary),
                    const SizedBox(height: 8),
                    _GroupedSurfaceCard(
                      children: [
                        for (var i = 0; i < recent.length; i++) ...[
                          if (i > 0) const _CardHairline(indent: 16),
                          _OverviewTaskRow(task: recent[i], onTap: () => controller.selectTask(recent[i])),
                        ],
                      ],
                    ),
                  ],
                  if (filtered.isEmpty && !controller.loadingSnapshot) ...[
                    GlassSurface(
                      tier: GlassTier.card,
                      borderRadius: AppShape.radiusLg,
                      padding: const EdgeInsets.symmetric(horizontal: 24, vertical: 40),
                      child: Column(
                        mainAxisSize: MainAxisSize.min,
                        children: [
                          Icon(
                            controller.gatewayOnline ? AppIcons.tasks : AppIcons.offline,
                            size: 28,
                            color: colors.textTertiary,
                          ),
                          const SizedBox(height: 12),
                          Text(
                            controller.gatewayOnline ? '暂无匹配的任务会话' : '本机网关离线，无法加载实时会话',
                            style: theme.textTheme.titleSmall,
                          ),
                          const SizedBox(height: 6),
                          Text(
                            controller.gatewayOnline
                                ? '可在左侧切换助手与状态筛选，或点击右上角刷新。'
                                : '您仍可直接进入“应用与路径”扫描、校验并保存软件路径绑定。',
                            textAlign: TextAlign.center,
                            style: theme.textTheme.bodySmall?.copyWith(color: colors.textTertiary),
                          ),
                        ],
                      ),
                    ),
                  ],
                ],
              ),
            );
          },
        ),
        // Floating top-right circular glass Refresh button (44px, matching DSH-Go-30-agents-1280-light.png).
        Positioned(
          top: 12,
          right: 16,
          child: GlassCircleButton(
            key: const ValueKey('overview-refresh-btn'),
            icon: AppIcons.refresh,
            size: 44,
            iconSize: 20,
            busy: controller.refreshingSnapshot,
            tooltip: '刷新多助手总览',
            onPressed: () => controller.refreshSnapshot(fresh: true),
          ),
        ),
      ],
    );
  }
}

class _GroupedSurfaceCard extends StatelessWidget {
  const _GroupedSurfaceCard({required this.children});

  final List<Widget> children;

  @override
  Widget build(BuildContext context) {
    return GlassSurface(
      tier: GlassTier.card,
      borderRadius: AppShape.radiusLg,
      child: ClipRRect(
        borderRadius: AppShape.radiusLg,
        child: Material(
          type: MaterialType.transparency,
          child: Padding(
            padding: const EdgeInsets.symmetric(vertical: 4),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              mainAxisSize: MainAxisSize.min,
              children: children,
            ),
          ),
        ),
      ),
    );
  }
}

class _CardHairline extends StatelessWidget {
  const _CardHairline({required this.indent});

  final double indent;

  @override
  Widget build(BuildContext context) {
    return Divider(
      height: 1,
      thickness: 0.5,
      indent: indent,
      endIndent: 16,
      color: DshSurfaces.of(context).card.hairline,
    );
  }
}

class _PartialAlertBanner extends StatelessWidget {
  const _PartialAlertBanner({
    required this.alert,
    required this.onStartGateway,
    required this.onOpenApps,
  });

  final PartialAlertSummary alert;
  final VoidCallback onStartGateway;
  final VoidCallback onOpenApps;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final colors = DshColors.of(context);
    final dark = theme.brightness == Brightness.dark;
    final tint = alert.gatewayOffline ? colors.danger : colors.warning;
    final baseCard = DshSurfaces.of(context).card;
    final style = baseCard.copyWith(
      fill: Color.alphaBlend(tint.withValues(alpha: dark ? 0.12 : 0.07), baseCard.fill),
      fallbackFill: Color.alphaBlend(tint.withValues(alpha: dark ? 0.12 : 0.07), baseCard.fallbackFill),
      hairline: tint.withValues(alpha: 0.30),
    );

    return GlassSurface(
      key: const ValueKey('partial-alert-banner'),
      tier: GlassTier.card,
      borderRadius: AppShape.radiusLg,
      style: style,
      padding: const EdgeInsets.symmetric(horizontal: 18, vertical: 13),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.center,
        children: [
          Icon(alert.gatewayOffline ? AppIcons.offline : AppIcons.stale, size: 18, color: tint),
          const SizedBox(width: 12),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  alert.gatewayOffline ? '本机网关当前离线' : '部分助手状态待核实',
                  style: theme.textTheme.titleSmall?.copyWith(color: tint, fontWeight: FontWeight.w600),
                ),
                const SizedBox(height: 2),
                for (final msg in alert.messages)
                  Text(
                    msg,
                    style: theme.textTheme.bodySmall?.copyWith(color: theme.colorScheme.onSurfaceVariant),
                  ),
              ],
            ),
          ),
          const SizedBox(width: 12),
          if (alert.gatewayOffline)
            FilledButton.tonal(onPressed: onStartGateway, child: const Text('启动网关'))
          else
            TextButton(onPressed: onOpenApps, child: const Text('应用与路径')),
        ],
      ),
    );
  }
}

class _ProviderOverviewRow extends StatelessWidget {
  const _ProviderOverviewRow({
    required this.provider,
    required this.gatewayOnline,
    required this.selected,
    required this.onTap,
  });

  final WorkbenchProviderSummary provider;
  final bool gatewayOnline;
  final bool selected;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final colors = DshColors.of(context);
    final metrics = formatProviderMetrics(provider, gatewayOnline: gatewayOnline);
    final isOffline = !gatewayOnline || provider.status == 'offline' || provider.status == 'error';
    final isDegraded = provider.partial || provider.status == 'degraded';
    final statusDot = isOffline
        ? colors.danger
        : isDegraded
        ? colors.warning
        : colors.success;

    final subParts = <String>[
      provider.statusLabel,
      if (provider.runtimeLabel != null && provider.runtimeLabel!.trim().isNotEmpty) provider.runtimeLabel!.trim(),
      if (provider.partial && (provider.error ?? provider.partialReason) != null)
        sanitizePlainText(provider.error ?? provider.partialReason),
    ];

    final metricParts = <String>[];
    if (provider.needsMeCount > 0) {
      metricParts.add('待处理 ${metrics.needsMeText}');
    }
    if (metrics.totalActive > 0) {
      metricParts.add('运行 ${metrics.runningText}${metrics.runningSubText ?? ''}');
    }
    if (metricParts.isEmpty) {
      metricParts.add(metrics.isUnverified ? '待核实' : '空闲');
    }

    return InkWell(
      key: ValueKey('provider-card-${provider.agent.wire}'),
      onTap: onTap,
      child: Container(
        color: selected ? sessionSelectionColor(context) : Colors.transparent,
        padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 12),
        child: Row(
          children: [
            AssistantIconTile(agent: provider.agent, size: 36),
            const SizedBox(width: 12),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    provider.label,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: theme.textTheme.bodyLarge?.copyWith(fontSize: 15, fontWeight: FontWeight.w500),
                  ),
                  const SizedBox(height: 1),
                  Text(
                    subParts.join(' · '),
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: theme.textTheme.bodySmall?.copyWith(color: colors.textTertiary, fontSize: 12.5),
                  ),
                ],
              ),
            ),
            const SizedBox(width: 12),
            Text(
              metricParts.join(' · '),
              style: AppType.tabular(
                theme.textTheme.bodySmall!.copyWith(
                  color: provider.needsMeCount > 0
                      ? colors.warning
                      : metrics.totalActive > 0
                      ? scheme.primary
                      : colors.textTertiary,
                  fontWeight: (provider.needsMeCount > 0 || metrics.totalActive > 0) ? FontWeight.w600 : FontWeight.w400,
                ),
              ),
            ),
            const SizedBox(width: 10),
            StatusDot(color: statusDot, size: 7),
            const SizedBox(width: 6),
            Icon(AppIcons.arrowRight, size: 18, color: colors.textDisabled),
          ],
        ),
      ),
    );
  }
}

class _OverviewGroupEyebrow extends StatelessWidget {
  const _OverviewGroupEyebrow({
    required this.title,
    required this.count,
    required this.dotColor,
  });

  final String title;
  final int count;
  final Color dotColor;

  @override
  Widget build(BuildContext context) {
    final colors = DshColors.of(context);
    return Padding(
      padding: const EdgeInsets.symmetric(horizontal: 8),
      child: Row(
        children: [
          StatusDot(color: dotColor, size: 6.5),
          const SizedBox(width: 7),
          Text(
            title,
            style: Theme.of(context).textTheme.labelMedium?.copyWith(
              color: colors.textTertiary,
              fontWeight: FontWeight.w500,
            ),
          ),
          const SizedBox(width: 6),
          Text(
            '$count',
            style: AppType.tabular(Theme.of(context).textTheme.labelSmall!.copyWith(color: colors.textTertiary)),
          ),
        ],
      ),
    );
  }
}

class _OverviewTaskRow extends StatelessWidget {
  const _OverviewTaskRow({required this.task, required this.onTap});

  final WorkbenchTaskItem task;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final colors = DshColors.of(context);
    final meta = getStateDisplayMeta(task.rawState, fallbackLabel: task.stateLabel);
    final dotColor = toneColor(context, meta.tone);
    final copy = buildDeduplicatedTaskCopy(
      latestStep: task.latestStep,
      summary: task.summary,
      waitReason: task.waitReason,
      pendingApprovals: task.pendingApprovals,
      pendingQuestions: task.pendingQuestions,
    );
    final subtitleText = copy.waitLine.isNotEmpty
        ? copy.waitLine
        : copy.preview.isNotEmpty
        ? copy.preview
        : [
            task.agent.label,
            if (sanitizePlainText(task.runtimeLabel).trim().isNotEmpty) sanitizePlainText(task.runtimeLabel).trim(),
            sanitizePlainText(task.project),
          ].join(' · ');

    return InkWell(
      key: ValueKey('overview-task-${task.identityKey}'),
      onTap: onTap,
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 12),
        child: Row(
          children: [
            AssistantIconTile(agent: task.agent, size: 34),
            const SizedBox(width: 12),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    sanitizePlainText(task.title, '未命名对话'),
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: theme.textTheme.bodyLarge?.copyWith(fontSize: 15, fontWeight: FontWeight.w500),
                  ),
                  const SizedBox(height: 2),
                  Text(
                    subtitleText,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: theme.textTheme.bodySmall?.copyWith(
                      color: copy.waitLine.isNotEmpty ? colors.warning : colors.textTertiary,
                      fontSize: 12.5,
                    ),
                  ),
                ],
              ),
            ),
            const SizedBox(width: 12),
            Column(
              crossAxisAlignment: CrossAxisAlignment.end,
              children: [
                Row(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    StatusDot(color: dotColor, size: 6.5),
                    const SizedBox(width: 5),
                    Text(
                      meta.label,
                      style: theme.textTheme.labelSmall?.copyWith(color: colors.textTertiary, fontWeight: FontWeight.w500),
                    ),
                  ],
                ),
                const SizedBox(height: 2),
                Text(
                  formatRelativeTime(task.updatedAt ?? task.lastActivityAt),
                  style: AppType.tabular(theme.textTheme.labelSmall!.copyWith(color: colors.textTertiary, fontSize: 11)),
                ),
              ],
            ),
            const SizedBox(width: 6),
            Icon(AppIcons.arrowRight, size: 18, color: colors.textDisabled),
          ],
        ),
      ),
    );
  }
}

/// Selected task reading view — pixel-faithful to upstream DSH Go `DSH-Go-01-chat-1280-light.png` & `dark.png`:
/// - Compact floating chrome-glass title capsule on the left (shrink-wrapped with soft shadow)
/// - Compact floating circular glass action buttons on the right
/// - Open reading canvas (720px maxWidth): right-aligned soft sky-blue/slate-blue user bubble,
///   assistant prose rendered DIRECTLY on the canvas (no boxed reply cards!), dynamic bottom scroll
///   clearance measured from the live rendered dock height so even a 6-line draft + task bar NEVER
///   occludes the last message, plus smart bottom-stickiness when growing near the bottom.
class _TaskReadingView extends StatefulWidget {
  const _TaskReadingView({
    required this.controller,
    required this.task,
    required this.inspectorInlineAvailable,
    required this.onOpenNarrowInspector,
  });

  final WorkbenchController controller;
  final WorkbenchTaskItem task;
  final bool inspectorInlineAvailable;
  final VoidCallback onOpenNarrowInspector;

  @override
  State<_TaskReadingView> createState() => _TaskReadingViewState();
}

class _TaskReadingViewState extends State<_TaskReadingView> {
  // Exact upstream 2560x1440 QHD calibration (all caps are natural no-ops at 1280x800):
  // - Top floating header centered within 960px (x=732..1692 on 2560x1440)
  // - Reading prose centered within AppSpace.readingWidth (720px)
  // - Floating bottom dock (task bar + composer) centered within AppSpace.floatingWidth (696px, x=864..1560)
  static const double _maxHeaderWidth = 960.0;
  static const double _maxProseWidth = AppSpace.readingWidth;
  static const double _maxDockWidth = AppSpace.floatingWidth;

  final ScrollController _scrollController = ScrollController();
  double? _measuredDockHeight;
  double _lastAppliedBottomPad = 0.0;

  @override
  void dispose() {
    _scrollController.dispose();
    super.dispose();
  }

  void _scheduleBottomFollowIfNearBottom() {
    if (!_scrollController.hasClients || !_scrollController.position.hasContentDimensions) return;
    final pos = _scrollController.position;
    final wasNearBottom = (pos.maxScrollExtent - pos.pixels) <= 32.0;
    if (!wasNearBottom) return;
    SchedulerBinding.instance.addPostFrameCallback((_) {
      if (!mounted || !_scrollController.hasClients || !_scrollController.position.hasContentDimensions) return;
      _scrollController.jumpTo(_scrollController.position.maxScrollExtent);
    });
  }

  void _onDockHeightChanged(double nextHeight) {
    if (!mounted) return;
    final prevHeight = _measuredDockHeight;
    if (prevHeight != null && (prevHeight - nextHeight).abs() <= 0.5) return;
    final grew = prevHeight != null && nextHeight > prevHeight + 0.5;
    if (grew) {
      _scheduleBottomFollowIfNearBottom();
    }
    setState(() => _measuredDockHeight = nextHeight);
  }

  Future<void> _launchOriginalApp(BuildContext context, WorkbenchOpenHint openHint, WorkbenchTaskDetail? detail) async {
    final task = widget.task;
    final res = await widget.controller.launchApp(
      openHint.app,
      taskId: task.id,
      workspace: detail?.workspace ?? task.workspace,
      scope: task.scope,
    );
    if (!context.mounted) return;
    ScaffoldMessenger.of(context).showSnackBar(
      SnackBar(
        content: Text(
          res.ok
              ? (res.message ?? '已触发打开 ${task.agent.label}。')
              : (res.error ?? '请手动切换到 ${task.agent.label} 处理。'),
        ),
      ),
    );
  }

  Future<void> _copyTaskMeta(BuildContext context, WorkbenchTaskDetail? detail) async {
    final task = widget.task;
    final workspace = sanitizePlainText(detail?.workspace ?? task.workspace).trim();
    final scope = sanitizePlainText(detail?.scope ?? task.scope).trim();
    final parts = <String>[
      '${task.agent.label} 会话 ID: ${task.id}',
      if (scope.isNotEmpty) '作用域: $scope',
      if (workspace.isNotEmpty) '工作区: $workspace',
    ];
    final res = await widget.controller.copyText(parts.join('\n'));
    if (!context.mounted) return;
    ScaffoldMessenger.of(context).showSnackBar(
      SnackBar(content: Text(res.ok ? (res.message ?? '已复制会话 ID 与工作区。') : (res.error ?? '复制失败。'))),
    );
  }

  @override
  Widget build(BuildContext context) {
    final controller = widget.controller;
    final task = widget.task;
    final inspectorInlineAvailable = widget.inspectorInlineAvailable;
    final onOpenNarrowInspector = widget.onOpenNarrowInspector;
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final colors = DshColors.of(context);
    final detail = controller.taskDetail?.identityKey == task.identityKey ? controller.taskDetail : null;
    final rawState = detail?.rawState ?? task.rawState;
    final stateLabel = detail?.stateLabel ?? task.stateLabel;
    final meta = getStateDisplayMeta(rawState, fallbackLabel: stateLabel);
    final dotColor = toneColor(context, meta.tone);
    final waitReason = detail?.waitReason ?? task.waitReason;
    final pendingApprovals = detail?.pendingApprovals ?? task.pendingApprovals;
    final pendingQuestions = detail?.pendingQuestions ?? task.pendingQuestions;
    final openHint = detail?.openHint ?? task.openHint;
    final runtimeLabel = sanitizePlainText(detail?.runtimeLabel ?? task.runtimeLabel).trim();
    final copy = buildDeduplicatedTaskCopy(
      latestStep: task.latestStep,
      summary: task.summary,
      waitReason: waitReason,
      pendingApprovals: pendingApprovals,
      pendingQuestions: pendingQuestions,
    );
    final progress = resolveEffectiveProgress(
      task,
      detail,
      gatewayOnline: controller.gatewayOnline,
      unverified: controller.selectedTaskUnverified && controller.selectedIdentityKey == task.identityKey,
    );
    final composerCap = resolveEffectiveComposerCapability(
      task,
      detail,
      gatewayOnline: controller.gatewayOnline,
      unverified: controller.selectedTaskUnverified && controller.selectedIdentityKey == task.identityKey,
    );
    final showProgressBar = shouldShowTaskProgressBar(progress);
    final hasFeedbackBanner =
        (controller.composerErrorFor(task.identityKey)?.isNotEmpty ?? false) ||
        (controller.composerNoticeFor(task.identityKey)?.isNotEmpty ?? false);

    final statusLineText = [
      meta.label,
      task.agent.label,
      if (runtimeLabel.isNotEmpty) runtimeLabel,
    ].join(' · ');

    final showSideInspector = inspectorInlineAvailable && controller.inspectorOpen;
    final showInspectorExpandBtn = !showSideInspector;
    final fullTitle = sanitizePlainText(detail?.title ?? task.title, '未命名对话');

    // Dynamic bottom scroll clearance driven by the ACTUAL rendered dock height (including
    // 16px bottom margin, 1..6 line composer, optional 36px task bar + 6px gap, and optional
    // feedback banner) + 20px breathing room so the last message is NEVER occluded!
    final fallbackDockHeight = (showProgressBar ? 106.0 : 64.0) + (hasFeedbackBanner ? 44.0 : 0.0);
    final bottomScrollPad = (_measuredDockHeight ?? fallbackDockHeight) + 20.0;
    if (bottomScrollPad > _lastAppliedBottomPad + 0.5 && _lastAppliedBottomPad > 0) {
      _scheduleBottomFollowIfNearBottom();
    }
    _lastAppliedBottomPad = bottomScrollPad;

    return Stack(
      children: [
        // Exclude both docks from the scroll viewport, including during mid-page reading.
        Positioned.fill(
          top: 64,
          bottom: bottomScrollPad - 12,
          child: SingleChildScrollView(
            key: const ValueKey('task-reading-scroll'),
            controller: _scrollController,
            clipBehavior: Clip.hardEdge,
            padding: const EdgeInsets.fromLTRB(24, 4, 24, 12),
            child: Center(
              child: ConstrainedBox(
                constraints: const BoxConstraints(maxWidth: _maxProseWidth),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    if (controller.selectedTaskUnverified) ...[
                      _InlineStatusCallout(
                        key: const ValueKey('task-unverified-callout'),
                        icon: AppIcons.stale,
                        tint: colors.warning,
                        text: sanitizePlainText(
                          controller.selectedTaskUnverifiedReason,
                          '当前快照未完整同步，该对话状态待核实，暂保留上次已读取内容。',
                        ),
                      ),
                      const SizedBox(height: 16),
                    ],
                    if (controller.loadingDetail && detail == null)
                      const Padding(
                        padding: EdgeInsets.symmetric(vertical: 56),
                        child: Center(
                          child: SizedBox.square(dimension: 22, child: CircularProgressIndicator(strokeWidth: 2)),
                        ),
                      )
                    else if (controller.detailError != null && detail == null)
                      GlassSurface(
                        tier: GlassTier.card,
                        borderRadius: AppShape.radiusLg,
                        padding: const EdgeInsets.all(18),
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            Text(
                              '暂未能读取任务详情',
                              style: theme.textTheme.titleSmall?.copyWith(color: colors.danger),
                            ),
                            const SizedBox(height: 6),
                            SelectableText(
                              sanitizePlainText(controller.detailError),
                              style: theme.textTheme.bodySmall?.copyWith(color: scheme.onSurfaceVariant),
                            ),
                            const SizedBox(height: 12),
                            OutlinedButton.icon(
                              onPressed: controller.refreshSelectedTaskDetail,
                              icon: const Icon(AppIcons.refresh, size: 15),
                              label: const Text('重试读取'),
                            ),
                          ],
                        ),
                      )
                    else if (detail != null && detail.messages.isNotEmpty)
                      for (final msg in detail.messages) ...[
                        _MessageBlock(message: msg,controller: controller),
                        const SizedBox(height: 20),
                      ]
                    else ...[
                      Padding(
                        padding: const EdgeInsets.symmetric(vertical: 8),
                        child: copy.preview.isNotEmpty
                            ? ReplyMarkdown(text: copy.preview, controller: controller)
                            : Text('当前暂无更多可见消息记录。', style: theme.textTheme.bodyMedium),
                      ),
                      const SizedBox(height: 16),
                    ],
                    if (copy.waitLine.isNotEmpty) ...[
                      _InlineStatusCallout(
                        key: const ValueKey('task-wait-callout'),
                        icon: meta.tone == SemanticTone.danger ? AppIcons.approval : AppIcons.question,
                        tint: meta.tone == SemanticTone.danger ? colors.danger : colors.warning,
                        text: copy.waitLine,
                        hint: sanitizePlainText(openHint.actionNote, '审批确认请在原软件内处理。'),
                        actionLabel: sanitizePlainText(openHint.label, '打开原应用'),
                        onAction: () => _launchOriginalApp(context, openHint, detail),
                      ),
                    ],
                  ],
                ),
              ),
            ),
          ),
        ),
        // Top floating chrome-glass header bar centered over the reading column
        // (on 1280x800 center width 634 <= 800 stays 100% identical; on 2K QHD stays unified above prose).
        Positioned(
          top: 0,
          left: 0,
          right: 0,
          child: SizedBox(
            height: 56,
            child: Center(
              child: ConstrainedBox(
                constraints: const BoxConstraints(maxWidth: _maxHeaderWidth),
                child: Padding(
                  padding: const EdgeInsets.fromLTRB(16, 6, 16, 6),
                  child: Row(
                crossAxisAlignment: CrossAxisAlignment.center,
                children: [
                  Expanded(
                    child: Align(
                      alignment: Alignment.centerLeft,
                      child: Tooltip(
                        message: fullTitle,
                        waitDuration: const Duration(milliseconds: 500),
                        child: ConstrainedBox(
                          constraints: const BoxConstraints(minHeight: 44),
                          child: GlassSurface(
                            key: const ValueKey('chat-title-pill'),
                            tier: GlassTier.chrome,
                            stadium: true,
                            onTap: inspectorInlineAvailable ? controller.toggleInspector : onOpenNarrowInspector,
                            padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 4),
                            child: Column(
                              mainAxisSize: MainAxisSize.min,
                              mainAxisAlignment: MainAxisAlignment.center,
                              crossAxisAlignment: CrossAxisAlignment.start,
                              children: [
                                Text(
                                  fullTitle,
                                  maxLines: 1,
                                  overflow: TextOverflow.ellipsis,
                                  style: theme.textTheme.titleSmall?.copyWith(
                                    fontSize: 15,
                                    height: 1.3,
                                    fontWeight: FontWeight.w600,
                                    color: scheme.onSurface,
                                  ),
                                ),
                                Row(
                                  mainAxisSize: MainAxisSize.min,
                                  children: [
                                    StatusDot(color: dotColor, size: 6),
                                    const SizedBox(width: 5),
                                    Flexible(
                                      child: Text(
                                        statusLineText,
                                        maxLines: 1,
                                        overflow: TextOverflow.ellipsis,
                                        style: theme.textTheme.labelSmall?.copyWith(
                                          fontSize: 11,
                                          height: 1.25,
                                          color: (meta.tone == SemanticTone.warning || meta.tone == SemanticTone.danger)
                                              ? dotColor
                                              : colors.textTertiary,
                                        ),
                                      ),
                                    ),
                                  ],
                                ),
                              ],
                            ),
                          ),
                        ),
                      ),
                    ),
                  ),
                  const SizedBox(width: 10),
                  Row(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      GlassCircleButton(
                        key: const ValueKey('center-refresh-detail'),
                        icon: AppIcons.refresh,
                        size: 44,
                        iconSize: 20,
                        busy: controller.loadingDetail,
                        tooltip: '刷新该任务详情',
                        onPressed: controller.refreshSelectedTaskDetail,
                      ),
                      if (!showSideInspector) ...[
                        const SizedBox(width: 8),
                        GlassCircleButton(
                          key: const ValueKey('center-open-native-app'),
                          icon: AppIcons.launch,
                          size: 44,
                          iconSize: 20,
                          tooltip: sanitizePlainText(openHint.label, '打开原应用'),
                          onPressed: () => _launchOriginalApp(context, openHint, detail),
                        ),
                      ],
                      if (showInspectorExpandBtn) ...[
                        const SizedBox(width: 8),
                        GlassCircleButton(
                          key: const ValueKey('narrow-inspector-toggle'),
                          icon: AppIcons.inspector,
                          size: 44,
                          iconSize: 20,
                          tooltip: '展开任务详情栏',
                          onPressed: inspectorInlineAvailable
                              ? () => controller.setInspectorOpen(true)
                              : onOpenNarrowInspector,
                        ),
                      ],
                      const SizedBox(width: 8),
                      GlassCircleButton(
                        key: const ValueKey('task-back-overview'),
                        icon: AppIcons.close,
                        size: 44,
                        iconSize: 20,
                        tooltip: '关闭回到总览  Esc',
                        onPressed: controller.clearSelection,
                      ),
                    ],
                  ),
                ],
              ),
            ),
          ),
        ),
        ),
        ),
        // Bottom floating thin task progress bar + real 48px floating composer capsule
        // (exact 1280x800 coordinates: x297..908, task bar y694..730, 6px gap, composer y736..784,
        // 16px bottom margin so the 8px downward chrome drop shadow is NEVER clipped; on 2K QHD
        // cleanly centered within 776px unified with top header & prose!).
        Positioned(
          left: 0,
          right: 0,
          bottom: 0,
          child: _MeasureHeight(
            onHeightChanged: _onDockHeightChanged,
            child: Padding(
              padding: const EdgeInsets.fromLTRB(AppSpace.floatInset, 0, AppSpace.floatInset, 16),
              child: Center(
                child: ConstrainedBox(
                  constraints: const BoxConstraints(maxWidth: _maxDockWidth),
                  child: FloatingComposer(
                    controller: controller,
                    task: task,
                    detail: detail,
                    progress: progress,
                    capability: composerCap,
                    onLaunchOriginalApp: () => _launchOriginalApp(context, openHint, detail),
                    onCopyMeta: () => _copyTaskMeta(context, detail),
                    dockAbove: showProgressBar
                        ? TaskProgressBar(
                            progress: progress,
                            rawState: rawState,
                            visible: controller.isVisible,
                            onTap: () => controller.focusTrajectoryTab(
                              onOpenNarrow: inspectorInlineAvailable ? null : onOpenNarrowInspector,
                            ),
                          )
                        : null,
                  ),
                ),
              ),
            ),
          ),
        ),
      ],
    );
  }
}

/// Reports laid-out height changes to parent via post-frame callback (zero polling timers).
class _MeasureHeight extends SingleChildRenderObjectWidget {
  const _MeasureHeight({required this.onHeightChanged, required super.child});

  final ValueChanged<double> onHeightChanged;

  @override
  RenderObject createRenderObject(BuildContext context) => _RenderMeasureHeight(onHeightChanged);

  @override
  void updateRenderObject(BuildContext context, _RenderMeasureHeight renderObject) {
    renderObject.onHeightChanged = onHeightChanged;
  }
}

class _RenderMeasureHeight extends RenderProxyBox {
  _RenderMeasureHeight(this.onHeightChanged);

  ValueChanged<double> onHeightChanged;
  double? _lastReportedHeight;

  @override
  void performLayout() {
    super.performLayout();
    final h = size.height;
    if (_lastReportedHeight == null || (_lastReportedHeight! - h).abs() > 0.5) {
      _lastReportedHeight = h;
      SchedulerBinding.instance.addPostFrameCallback((_) {
        if (attached) onHeightChanged(h);
      });
    }
  }
}

/// Calm, translucent inline callout (replaces heavy stacked cards and duplicate bottom bar).
class _InlineStatusCallout extends StatelessWidget {
  const _InlineStatusCallout({
    super.key,
    required this.icon,
    required this.tint,
    required this.text,
    this.hint,
    this.actionLabel,
    this.onAction,
  });

  final IconData icon;
  final Color tint;
  final String text;
  final String? hint;
  final String? actionLabel;
  final VoidCallback? onAction;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final colors = DshColors.of(context);
    final dark = theme.brightness == Brightness.dark;
    final baseCard = DshSurfaces.of(context).card;
    final style = baseCard.copyWith(
      fill: Color.alphaBlend(tint.withValues(alpha: dark ? 0.12 : 0.07), baseCard.fill),
      fallbackFill: Color.alphaBlend(tint.withValues(alpha: dark ? 0.12 : 0.07), baseCard.fallbackFill),
      hairline: tint.withValues(alpha: dark ? 0.30 : 0.24),
    );

    return GlassSurface(
      tier: GlassTier.card,
      borderRadius: AppShape.radiusLg,
      style: style,
      padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 13),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Padding(
            padding: const EdgeInsets.only(top: 1.5),
            child: Icon(icon, size: 17, color: tint),
          ),
          const SizedBox(width: 11),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                SelectableText(
                  text,
                  style: theme.textTheme.bodyMedium?.copyWith(
                    color: theme.colorScheme.onSurface,
                    fontWeight: FontWeight.w500,
                    height: 1.45,
                  ),
                ),
                if (hint != null && hint!.isNotEmpty) ...[
                  const SizedBox(height: 3),
                  Text(
                    hint!,
                    style: theme.textTheme.bodySmall?.copyWith(color: colors.textTertiary, height: 1.45),
                  ),
                ],
              ],
            ),
          ),
          if (actionLabel != null && onAction != null) ...[
            const SizedBox(width: 12),
            DesktopHover(
              onTap: onAction,
              semanticLabel: actionLabel,
              borderRadius: BorderRadius.circular(999),
              rest: tint.withValues(alpha: dark ? 0.18 : 0.11),
              border: BorderSide(color: tint.withValues(alpha: dark ? 0.35 : 0.24), width: 0.5),
              child: Padding(
                padding: const EdgeInsets.symmetric(horizontal: 11, vertical: 5),
                child: Text(
                  actionLabel!,
                  style: theme.textTheme.labelSmall?.copyWith(
                    color: tint,
                    fontWeight: FontWeight.w600,
                  ),
                ),
              ),
            ),
          ],
        ],
      ),
    );
  }
}

/// User and system messages stay literal. Assistant Markdown uses native widgets only.
/// Matches upstream `UserBubble` (soft rounded right-aligned bubble, no border) and open-canvas assistant prose.
class _MessageBlock extends StatelessWidget {
  const _MessageBlock({required this.message,required this.controller});

  final WorkbenchController controller;

  final WorkbenchTaskMessage message;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final colors = DshColors.of(context);
    final surfaces = DshSurfaces.of(context);
    final dark = theme.brightness == Brightness.dark;
    final isUser = message.role.toLowerCase() == 'user';
    final isSystem = message.role.toLowerCase() == 'system';
    final text = sanitizePlainText(message.text);
    final clock = message.timestamp != null ? formatClockTime(message.timestamp) : null;

    if (isUser) {
      return Column(
        crossAxisAlignment: CrossAxisAlignment.end,
        children: [
          if (message.imageCount > 0) Padding(
            padding: const EdgeInsets.only(bottom: 5),
            child: Row(mainAxisSize: MainAxisSize.min, children: [
              Icon(Icons.image_outlined, color: colors.textTertiary, size: 16),
              const SizedBox(width: 5),
              Text('${message.imageCount} 张图片', style: theme.textTheme.bodySmall),
            ]),
          ),
          if (message.imageCount == 0 || text.trim() != '[图片]')
          ConstrainedBox(
            constraints: const BoxConstraints(maxWidth: 560),
            child: DecoratedBox(
              decoration: ShapeDecoration(
                color: surfaces.userBubble,
                shape: AppShape.bubble,
              ),
              child: Padding(
                padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 8),
                child: SelectableText(
                  text,
                  style: theme.textTheme.bodyLarge?.copyWith(
                    fontSize: 16,
                    height: 1.65,
                    color: surfaces.onUserBubble,
                  ),
                ),
              ),
            ),
          ),
          if (clock != null && clock != '—') ...[
            const SizedBox(height: 4),
            Padding(
              padding: const EdgeInsets.only(right: 6),
              child: Text(
                clock,
                style: AppType.tabular(theme.textTheme.labelSmall!.copyWith(color: colors.textTertiary, fontSize: 11)),
              ),
            ),
          ],
        ],
      );
    }

    // Assistant / system prose rendered directly on the atmospheric canvas (no boxed card!).
    final step = message.stepLabel?.trim() ?? '';
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        if (step.isNotEmpty || isSystem) ...[
          Row(
            children: [
              DecoratedBox(
                decoration: BoxDecoration(
                  color: (isSystem ? scheme.onSurface : scheme.primary).withValues(alpha: dark ? 0.14 : 0.10),
                  borderRadius: BorderRadius.circular(6),
                ),
                child: SizedBox.square(
                  dimension: 20,
                  child: Icon(
                    isSystem ? AppIcons.info : AppIcons.code,
                    size: 12.5,
                    color: isSystem ? colors.textTertiary : scheme.primary,
                  ),
                ),
              ),
              const SizedBox(width: 8),
              Expanded(
                child: Text(
                  step.isNotEmpty ? sanitizePlainText(step) : '系统记录',
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: theme.textTheme.bodySmall?.copyWith(
                    color: colors.textTertiary,
                    fontSize: 12.5,
                  ),
                ),
              ),
              if (clock != null && clock != '—') ...[
                const SizedBox(width: 8),
                Text(
                  clock,
                  style: AppType.tabular(
                    theme.textTheme.labelSmall!.copyWith(color: colors.textTertiary, fontSize: 11),
                  ),
                ),
              ],
            ],
          ),
          const SizedBox(height: 8),
        ],
        if (isSystem) SelectableText(text,style:theme.textTheme.bodyMedium?.copyWith(color:scheme.onSurfaceVariant))
        else ReplyMarkdown(text:text,controller:controller),
        if (step.isEmpty && !isSystem && clock != null && clock != '—') ...[
          const SizedBox(height: 6),
          Text(
            clock,
            style: AppType.tabular(theme.textTheme.labelSmall!.copyWith(color: colors.textTertiary, fontSize: 11)),
          ),
        ],
      ],
    );
  }
}
