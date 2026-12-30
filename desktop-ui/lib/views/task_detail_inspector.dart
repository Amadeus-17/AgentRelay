// Adapted from https://github.com/ccch1mneyyy/dsh-Go (commit 8d197d8a9f0f77bdcaf953cc5c05e514425a1032)
// Source: app/lib/ui/session/session_detail_page.dart, app/lib/ui/chat/trajectory_sheet.dart,
// app/lib/ui/session/agent_conversation_panel.dart (GNU AGPL-3.0 in desktop-ui/LICENSE).
// Modified 2026-12-29 for AgentRelay Desktop UI:
// - Right 360px inspector with aligned 56px DetailPanelBar, 44px floating circular glass buttons,
//   3 real HeroStat figures (never fake tokens!), and GlassSegments with default active `轨迹` tab,
//   plus `信息` and `环境与路径`.
// - `轨迹` tab faithfully ports upstream turn summary card + vertical trajectory step rows with
//   tinted category icons, right-aligned real duration/clock, and thin horizontal progress bars.

import 'dart:math' as math;

import 'package:flutter/material.dart';

import '../models/workbench_models.dart';
import '../state/workbench_controller.dart';
import '../state/workbench_semantics.dart';
import '../theme/theme.dart';
import 'brand_mark.dart';
import 'task_progress_bar.dart';

class TaskDetailInspector extends StatefulWidget {
  const TaskDetailInspector({
    super.key,
    required this.controller,
    required this.task,
    required this.onClose,
  });

  final WorkbenchController controller;
  final WorkbenchTaskItem task;
  final VoidCallback onClose;

  @override
  State<TaskDetailInspector> createState() => _TaskDetailInspectorState();
}

class _TaskDetailInspectorState extends State<TaskDetailInspector> {
  bool _turnExpanded = true;

  Future<void> _launchOriginalApp(WorkbenchOpenHint openHint, WorkbenchTaskDetail? detail) async {
    final res = await widget.controller.launchApp(
      openHint.app,
      taskId: widget.task.id,
      workspace: detail?.workspace ?? widget.task.workspace,
      scope: widget.task.scope,
    );
    if (!mounted) return;
    ScaffoldMessenger.of(context).showSnackBar(
      SnackBar(
        content: Text(
          res.ok
              ? (res.message ?? '已触发打开 ${widget.task.agent.label}。')
              : (res.error ?? '请手动切换回 ${widget.task.agent.label} 处理。'),
        ),
      ),
    );
  }

  Future<void> _copyText(String text) async {
    if (text.trim().isEmpty) return;
    final res = await widget.controller.copyText(text.trim());
    if (!mounted) return;
    ScaffoldMessenger.of(context).showSnackBar(
      SnackBar(content: Text(res.ok ? (res.message ?? '已复制到剪贴板。') : (res.error ?? '复制失败。'))),
    );
  }

  static String _shortClock(Object? raw) {
    final dt = parseFlexibleDateTime(raw);
    if (dt == null) return '—';
    final hh = dt.hour.toString().padLeft(2, '0');
    final mm = dt.minute.toString().padLeft(2, '0');
    return '$hh:$mm';
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final colors = DshColors.of(context);
    final surfaces = DshSurfaces.of(context);
    final ctrl = widget.controller;
    final task = widget.task;
    final detail = ctrl.taskDetail?.identityKey == task.identityKey ? ctrl.taskDetail : null;
    final rawState = detail?.rawState ?? task.rawState;
    final stateLabel = detail?.stateLabel ?? task.stateLabel;
    final meta = getStateDisplayMeta(rawState, fallbackLabel: stateLabel);
    final openHint = detail?.openHint ?? task.openHint;
    final runtimeLabel = sanitizePlainText(detail?.runtimeLabel ?? task.runtimeLabel).trim();
    final pendingTotal = (detail?.pendingApprovals ?? task.pendingApprovals) +
        (detail?.pendingQuestions ?? task.pendingQuestions);
    final copy = buildDeduplicatedTaskCopy(
      latestStep: task.latestStep,
      summary: task.summary,
      waitReason: detail?.waitReason ?? task.waitReason,
      pendingApprovals: detail?.pendingApprovals ?? task.pendingApprovals,
      pendingQuestions: detail?.pendingQuestions ?? task.pendingQuestions,
    );
    final progress = resolveEffectiveProgress(
      task,
      detail,
      gatewayOnline: ctrl.gatewayOnline,
      unverified: ctrl.selectedTaskUnverified && ctrl.selectedIdentityKey == task.identityKey,
    );
    final trace = detail?.trace ?? const <WorkbenchTraceStep>[];

    final subtitleParts = <String>[
      task.agent.label,
      if (runtimeLabel.isNotEmpty) runtimeLabel,
      meta.label,
    ];

    final hasRealElapsed = (progress.active && progress.startedAt != null) || progress.elapsedMs != null;
    final updatedShort = _shortClock(detail?.updatedAt ?? task.updatedAt ?? task.lastActivityAt);
    final visibleMessagesValue = detail != null
        ? '${detail.messages.length}'
        : ctrl.loadingDetail
        ? '…'
        : '—';

    final tabIndex = ctrl.inspectorTabIndex.clamp(0, 2);

    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        // Top row aligned on the exact 56px line of center ChatHeader (matching upstream DetailPanelBar).
        SizedBox(
          height: 56,
          child: Padding(
            padding: const EdgeInsets.fromLTRB(22, 6, 16, 6),
            child: Row(
              children: [
                Expanded(
                  child: Semantics(
                    header: true,
                    child: Text(
                      '对话详情',
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: theme.textTheme.titleMedium?.copyWith(
                        fontSize: 17.5,
                        fontWeight: FontWeight.w600,
                        color: scheme.onSurface,
                      ),
                    ),
                  ),
                ),
                const SizedBox(width: 8),
                GlassCircleButton(
                  key: const ValueKey('inspector-open-native-app'),
                  icon: AppIcons.launch,
                  size: 44,
                  iconSize: 20,
                  tooltip: sanitizePlainText(openHint.label, '打开原应用'),
                  onPressed: () => _launchOriginalApp(openHint, detail),
                ),
                const SizedBox(width: 8),
                GlassCircleButton(
                  key: const ValueKey('inspector-collapse-btn'),
                  icon: AppIcons.inspector,
                  size: 44,
                  iconSize: 20,
                  tooltip: '收起右侧详情栏',
                  onPressed: widget.onClose,
                ),
              ],
            ),
          ),
        ),
        // Subtitle + 3 real HeroStat summary columns (matching upstream SessionHero; zero fake tokens!).
        Padding(
          padding: const EdgeInsets.fromLTRB(22, 0, 22, 16),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Text(
                subtitleParts.join(' · '),
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: theme.textTheme.bodyMedium?.copyWith(color: colors.textTertiary, fontSize: 13.5),
              ),
              const SizedBox(height: 14),
              Row(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Expanded(
                    child: hasRealElapsed
                        ? LiveElapsedTimer(
                            active: progress.active,
                            visible: ctrl.isVisible,
                            startedAt: progress.startedAt,
                            fallbackElapsedMs: progress.elapsedMs,
                            builder: (context, elapsed) => HeroStat(
                              value: elapsed == null
                                  ? updatedShort
                                  : progress.active
                                  ? formatElapsedClock(elapsed)
                                  : formatDurationSpan(elapsed),
                              label: '用时',
                            ),
                          )
                        : HeroStat(value: updatedShort, label: '更新时间'),
                  ),
                  const SizedBox(width: 12),
                  Expanded(
                    child: HeroStat(
                      value: trace.isNotEmpty ? '${trace.length}' : visibleMessagesValue,
                      label: trace.isNotEmpty ? '步骤' : '可见消息',
                    ),
                  ),
                  const SizedBox(width: 12),
                  Expanded(
                    child: HeroStat(
                      value: '$pendingTotal',
                      label: '待处理',
                      valueColor: pendingTotal > 0 ? colors.warning : null,
                    ),
                  ),
                ],
              ),
            ],
          ),
        ),
        // Upstream GlassSegments selector: 轨迹 (DEFAULT) / 信息 / 环境与路径.
        Padding(
          padding: const EdgeInsets.fromLTRB(16, 0, 16, 12),
          child: GlassSegments(
            key: const ValueKey('inspector-segments'),
            labels: const ['轨迹', '信息', '环境与路径'],
            selectedIndex: tabIndex,
            onSelected: ctrl.setInspectorTab,
          ),
        ),
        Expanded(
          child: SingleChildScrollView(
            key: ValueKey('inspector-tab-$tabIndex'),
            padding: const EdgeInsets.fromLTRB(16, 2, 16, 24),
            child: switch (tabIndex) {
              0 => _buildTrajectoryTab(
                context: context,
                task: task,
                detail: detail,
                progress: progress,
                trace: trace,
                rawState: rawState,
                stateLabel: stateLabel,
                copy: copy,
                openHint: openHint,
                surfaces: surfaces,
                colors: colors,
                theme: theme,
              ),
              1 => _buildOverviewTab(
                context: context,
                task: task,
                detail: detail,
                rawState: rawState,
                stateLabel: stateLabel,
                runtimeLabel: runtimeLabel,
                copy: copy,
                openHint: openHint,
                surfaces: surfaces,
                colors: colors,
                theme: theme,
              ),
              _ => _buildEnvironmentTab(
                context: context,
                task: task,
                detail: detail,
                runtimeLabel: runtimeLabel,
                openHint: openHint,
                theme: theme,
                colors: colors,
              ),
            },
          ),
        ),
      ],
    );
  }

  Widget _buildTrajectoryTab({
    required BuildContext context,
    required WorkbenchTaskItem task,
    required WorkbenchTaskDetail? detail,
    required WorkbenchTaskProgress progress,
    required List<WorkbenchTraceStep> trace,
    required String rawState,
    required String stateLabel,
    required DeduplicatedTaskCopy copy,
    required WorkbenchOpenHint openHint,
    required DshSurfaces surfaces,
    required DshColors colors,
    required ThemeData theme,
  }) {
    final ctrl = widget.controller;
    final scheme = theme.colorScheme;

    // 1. Offline / disconnected state -> honest card + Retry button.
    if (!ctrl.gatewayOnline || rawState == 'offline' || progress.mode == 'offline') {
      return GlassSurface(
        key: const ValueKey('trajectory-offline-card'),
        tier: GlassTier.card,
        borderRadius: AppShape.radiusLg,
        padding: const EdgeInsets.all(18),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(
              children: [
                Icon(AppIcons.offline, size: 18, color: colors.danger),
                const SizedBox(width: 8),
                Expanded(
                  child: Text(
                    '当前处于离线状态',
                    style: theme.textTheme.titleSmall?.copyWith(color: colors.danger, fontWeight: FontWeight.w600),
                  ),
                ),
              ],
            ),
            const SizedBox(height: 8),
            Text(
              sanitizePlainText(progress.note, '本机网关或助手未连接，暂无法同步实时执行轨迹。'),
              style: theme.textTheme.bodySmall?.copyWith(color: scheme.onSurfaceVariant, height: 1.5),
            ),
            const SizedBox(height: 12),
            OutlinedButton.icon(
              key: const ValueKey('trajectory-retry-btn'),
              onPressed: () {
                ctrl.triggerSnapshotRefresh(fresh: true, immediate: true);
                ctrl.refreshSelectedTaskDetail();
              },
              icon: const Icon(AppIcons.refresh, size: 15),
              label: const Text('重试连接'),
            ),
          ],
        ),
      );
    }

    // Extract latest visible user prompt for turn summary header (strictly real text!).
    String? latestPrompt;
    String? latestReplySnippet;
    if (detail != null) {
      for (var i = detail.messages.length - 1; i >= 0; i--) {
        final m = detail.messages[i];
        final role = m.role.toLowerCase();
        if (latestPrompt == null && role == 'user' && m.text.trim().isNotEmpty) {
          latestPrompt = sanitizePlainText(m.text).trim().replaceAll(RegExp(r'\s+'), ' ');
        } else if (latestReplySnippet == null && role == 'assistant' && m.text.trim().isNotEmpty) {
          latestReplySnippet = sanitizePlainText(m.text).trim().replaceAll(RegExp(r'\s+'), ' ');
        }
        if (latestPrompt != null && latestReplySnippet != null) break;
      }
    }

    final turnWhen = formatTurnWhen(progress.startedAt ?? detail?.updatedAt ?? task.updatedAt ?? task.lastActivityAt);
    final turnHeading = progress.active
        ? (turnWhen.isNotEmpty ? '当前轮次 · $turnWhen' : '当前轮次')
        : (turnWhen.isNotEmpty ? '本轮 · $turnWhen' : '本轮');

    final facts = <String>[
      if (trace.isNotEmpty) '${trace.length} 步',
      if (progress.isDeterminate) '进度 ${progress.completedSteps}/${progress.totalSteps}',
      if (progress.isBackground) '后台运行中',
      if (progress.stale) '待核实',
    ];

    final isWaiting = rawState == 'waiting_approval' || rawState == 'waiting_question' || progress.mode == 'waiting';
    final isBackground = progress.isBackground || rawState == 'background_running';

    // Real timeline total/max duration across measured steps (NEVER invented!).
    int totalMeasuredMs = 0;
    for (final s in trace) {
      if (s.durationMs != null && s.durationMs! > 0) {
        totalMeasuredMs += s.durationMs!;
      }
    }
    final turnStartDt = parseFlexibleDateTime(progress.startedAt);
    final effectiveTurnMs = progress.elapsedMs != null && progress.elapsedMs! > 0
        ? math.max(progress.elapsedMs!, totalMeasuredMs)
        : totalMeasuredMs;

    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        GlassSurface(
          key: const ValueKey('trajectory-turn-card'),
          tier: GlassTier.card,
          borderRadius: AppShape.radiusLg,
          child: ClipRRect(
            borderRadius: AppShape.radiusLg,
            child: Material(
              type: MaterialType.transparency,
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                mainAxisSize: MainAxisSize.min,
                children: [
                  InkWell(
                    onTap: () => setState(() => _turnExpanded = !_turnExpanded),
                    child: Padding(
                      padding: const EdgeInsets.fromLTRB(16, 14, 14, 14),
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Row(
                            children: [
                              Expanded(
                                child: Wrap(
                                  spacing: 8,
                                  runSpacing: 4,
                                  crossAxisAlignment: WrapCrossAlignment.center,
                                  children: [
                                    Text(
                                      turnHeading,
                                      style: AppType.tabular(
                                        theme.textTheme.labelMedium!.copyWith(
                                          color: colors.textTertiary,
                                          fontSize: 12,
                                        ),
                                      ),
                                    ),
                                    StatusPill(rawState: rawState, fallbackLabel: stateLabel, compact: true),
                                  ],
                                ),
                              ),
                              const SizedBox(width: 6),
                              LiveElapsedTimer(
                                active: progress.active,
                                visible: ctrl.isVisible,
                                startedAt: progress.startedAt,
                                fallbackElapsedMs: progress.elapsedMs,
                                builder: (context, elapsed) {
                                  if (elapsed == null) return const SizedBox.shrink();
                                  return Text(
                                    progress.active ? formatElapsedClock(elapsed) : formatDurationSpan(elapsed),
                                    key: const ValueKey('trajectory-turn-elapsed'),
                                    style: AppType.tabular(
                                      theme.textTheme.labelMedium!.copyWith(
                                        color: scheme.onSurfaceVariant,
                                        fontSize: 12,
                                      ),
                                    ),
                                  );
                                },
                              ),
                              const SizedBox(width: 2),
                              AnimatedRotation(
                                turns: _turnExpanded ? 0.5 : 0.0,
                                duration: AppMotion.of(context, AppMotion.collapse),
                                curve: AppMotion.collapseCurve,
                                child: Icon(AppIcons.expand, size: 18, color: scheme.onSurfaceVariant),
                              ),
                            ],
                          ),
                          if (latestPrompt != null && latestPrompt.isNotEmpty) ...[
                            const SizedBox(height: 8),
                            Text(
                              latestPrompt,
                              maxLines: 2,
                              overflow: TextOverflow.ellipsis,
                              style: theme.textTheme.bodyMedium?.copyWith(
                                fontSize: 14.5,
                                height: 1.48,
                                color: scheme.onSurface,
                              ),
                            ),
                          ],
                          if (facts.isNotEmpty) ...[
                            const SizedBox(height: 6),
                            Text(
                              facts.join(' · '),
                              style: AppType.tabular(
                                theme.textTheme.bodySmall!.copyWith(color: colors.textTertiary, fontSize: 12),
                              ),
                            ),
                          ],
                        ],
                      ),
                    ),
                  ),
                  if (_turnExpanded) ...[
                    Padding(
                      padding: const EdgeInsets.symmetric(horizontal: 16),
                      child: Divider(
                        height: 0.5,
                        thickness: 0.5,
                        color: scheme.outlineVariant.withValues(alpha: 0.5),
                      ),
                    ),
                    const SizedBox(height: 4),
                    if (trace.isNotEmpty)
                      for (var i = 0; i < trace.length; i++)
                        _TraceStepRow(
                          step: trace[i],
                          index: i,
                          totalSteps: trace.length,
                          turnStart: turnStartDt,
                          effectiveTurnMs: effectiveTurnMs,
                          visible: ctrl.isVisible,
                        )
                    else
                      _buildSparseTraceFallback(
                        context: context,
                        task: task,
                        progress: progress,
                        isWaiting: isWaiting,
                        isBackground: isBackground,
                        copy: copy,
                        latestReplySnippet: latestReplySnippet,
                        openHint: openHint,
                        detail: detail,
                      ),
                    if (progress.note != null && progress.note!.trim().isNotEmpty)
                      Padding(
                        padding: const EdgeInsets.fromLTRB(16, 4, 16, 12),
                        child: Text(
                          sanitizePlainText(progress.note!.trim()),
                          style: theme.textTheme.bodySmall?.copyWith(color: colors.textTertiary, height: 1.45),
                        ),
                      )
                    else
                      const SizedBox(height: 6),
                  ],
                ],
              ),
            ),
          ),
        ),
        if (isWaiting) ...[
          const SizedBox(height: 12),
          GlassSurface(
            key: const ValueKey('trajectory-waiting-guidance'),
            tier: GlassTier.card,
            borderRadius: AppShape.radiusLg,
            style: surfaces.card.copyWith(
              fill: Color.alphaBlend(
                colors.warning.withValues(alpha: theme.brightness == Brightness.dark ? 0.14 : 0.08),
                surfaces.card.fill,
              ),
              fallbackFill: colors.warningContainer,
              hairline: colors.warning.withValues(alpha: 0.30),
            ),
            padding: const EdgeInsets.all(14),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  rawState == 'waiting_question' ? '需要你回答后继续' : '需要你审批后继续',
                  style: theme.textTheme.labelMedium?.copyWith(color: colors.warning, fontWeight: FontWeight.w600),
                ),
                const SizedBox(height: 4),
                Text(
                  copy.waitLine.isNotEmpty
                      ? copy.waitLine
                      : sanitizePlainText(openHint.actionNote, '审批确认请在原软件内完成，本工作台不模拟审批提交。'),
                  style: theme.textTheme.bodySmall?.copyWith(color: scheme.onSurface, height: 1.45),
                ),
                const SizedBox(height: 10),
                OutlinedButton.icon(
                  onPressed: () => _launchOriginalApp(openHint, detail),
                  icon: const Icon(AppIcons.launch, size: 15),
                  label: Text(sanitizePlainText(openHint.label, '打开原应用处理')),
                ),
              ],
            ),
          ),
        ],
      ],
    );
  }

  Widget _buildSparseTraceFallback({
    required BuildContext context,
    required WorkbenchTaskItem task,
    required WorkbenchTaskProgress progress,
    required bool isWaiting,
    required bool isBackground,
    required DeduplicatedTaskCopy copy,
    required String? latestReplySnippet,
    required WorkbenchOpenHint openHint,
    required WorkbenchTaskDetail? detail,
  }) {
    final theme = Theme.of(context);
    final colors = DshColors.of(context);
    final fallbackSteps = <WorkbenchTraceStep>[];
    String honestNote;

    if (isWaiting) {
      fallbackSteps.add(
        WorkbenchTraceStep(
          id: 'fallback-wait',
          kind: 'waiting',
          category: task.rawState == 'waiting_question' ? 'question' : 'approval',
          title: copy.waitLine.isNotEmpty ? copy.waitLine : '等待原软件中的确认操作',
          status: 'waiting',
          startedAt: progress.startedAt ?? task.updatedAt,
        ),
      );
      honestNote = '请前往 ${task.agent.label} 原应用确认后继续，本工作台不模拟审批按钮。';
    } else if (isBackground) {
      fallbackSteps.add(
        WorkbenchTraceStep(
          id: 'fallback-bg',
          kind: 'status',
          category: 'other',
          title: sanitizePlainText(progress.currentStep ?? task.backgroundState, '后台运行中'),
          status: 'running',
          startedAt: progress.startedAt ?? task.lastActivityAt ?? task.updatedAt,
        ),
      );
      honestNote = '后台任务运行中，当前未上报细粒度步骤，状态将随快照自动同步。';
    } else if (progress.active) {
      fallbackSteps.add(
        WorkbenchTraceStep(
          id: 'fallback-run',
          kind: 'step',
          category: 'other',
          title: sanitizePlainText(progress.currentStep, '正在处理任务'),
          status: 'running',
          startedAt: progress.startedAt,
        ),
      );
      honestNote = '正在等待细粒度步骤更新。';
    } else {
      if (latestReplySnippet != null && latestReplySnippet.isNotEmpty) {
        fallbackSteps.add(
          WorkbenchTraceStep(
            id: 'fallback-reply',
            kind: 'reply',
            category: 'reply',
            title: '可见回复已更新',
            status: progress.mode == 'failed'
                ? 'failed'
                : progress.mode == 'interrupted'
                ? 'interrupted'
                : 'completed',
            endedAt: detail?.updatedAt ?? task.updatedAt,
          ),
        );
      }
      honestNote = '该助手当前仅提供可见回复与状态，未上报细粒度步骤。';
    }

    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        for (var i = 0; i < fallbackSteps.length; i++)
          _TraceStepRow(
            step: fallbackSteps[i],
            index: i,
            totalSteps: fallbackSteps.length,
            turnStart: parseFlexibleDateTime(progress.startedAt),
            effectiveTurnMs: progress.elapsedMs ?? 0,
            visible: widget.controller.isVisible,
          ),
        Padding(
          padding: const EdgeInsets.fromLTRB(16, 4, 16, 12),
          child: Text(
            honestNote,
            key: const ValueKey('trajectory-honest-note'),
            style: theme.textTheme.bodySmall?.copyWith(color: colors.textTertiary, height: 1.5),
          ),
        ),
      ],
    );
  }

  Widget _buildOverviewTab({
    required BuildContext context,
    required WorkbenchTaskItem task,
    required WorkbenchTaskDetail? detail,
    required String rawState,
    required String stateLabel,
    required String runtimeLabel,
    required DeduplicatedTaskCopy copy,
    required WorkbenchOpenHint openHint,
    required DshSurfaces surfaces,
    required DshColors colors,
    required ThemeData theme,
  }) {
    final workspace = sanitizePlainText(detail?.workspace ?? task.workspace).trim();
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        GlassSurface(
          tier: GlassTier.card,
          borderRadius: AppShape.radiusLg,
          padding: const EdgeInsets.fromLTRB(16, 15, 16, 6),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Row(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Expanded(
                    child: Text(
                      sanitizePlainText(detail?.title ?? task.title, '未命名对话'),
                      style: theme.textTheme.titleSmall?.copyWith(fontSize: 14.5, fontWeight: FontWeight.w600),
                    ),
                  ),
                ],
              ),
              const SizedBox(height: 10),
              Wrap(
                spacing: 6,
                runSpacing: 6,
                children: [
                  StatusPill(rawState: rawState, fallbackLabel: stateLabel, compact: true),
                  AgentChipBadge(agent: task.agent, runtimeLabel: runtimeLabel.isNotEmpty ? runtimeLabel : null),
                ],
              ),
              const SizedBox(height: 12),
              Divider(height: 1, thickness: 0.5, color: surfaces.card.hairline),
              const SizedBox(height: 12),
              _MetaRow(label: '所属助手', value: task.agent.label),
              _MetaRow(label: '运行环境', value: runtimeLabel.isNotEmpty ? runtimeLabel : '默认本机'),
              _MetaRow(label: '项目名称', value: sanitizePlainText(detail?.project ?? task.project, '未指定')),
              if (workspace.isNotEmpty) _MetaRow(label: '工作区路径', value: workspace, mono: true),
              _MetaRow(
                label: '最后活动',
                value: formatExactDateTime(detail?.updatedAt ?? task.updatedAt ?? task.lastActivityAt),
                mono: true,
              ),
              if (detail?.fetchedAt.isNotEmpty == true)
                _MetaRow(label: '详情同步', value: formatExactDateTime(detail!.fetchedAt), mono: true),
              if (task.backgroundRunning)
                _MetaRow(label: '后台状态', value: sanitizePlainText(task.backgroundState, '后台持续运行')),
            ],
          ),
        ),
        if (copy.waitLine.isNotEmpty) ...[
          const SizedBox(height: 12),
          GlassSurface(
            tier: GlassTier.card,
            borderRadius: AppShape.radiusLg,
            style: surfaces.card.copyWith(
              fill: Color.alphaBlend(
                colors.warning.withValues(alpha: theme.brightness == Brightness.dark ? 0.14 : 0.08),
                surfaces.card.fill,
              ),
              fallbackFill: colors.warningContainer,
              hairline: colors.warning.withValues(alpha: 0.30),
            ),
            padding: const EdgeInsets.all(14),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  '等待原因',
                  style: theme.textTheme.labelMedium?.copyWith(color: colors.warning, fontWeight: FontWeight.w600),
                ),
                const SizedBox(height: 4),
                SelectableText(
                  copy.waitLine,
                  style: theme.textTheme.bodySmall?.copyWith(color: theme.colorScheme.onSurface, height: 1.45),
                ),
              ],
            ),
          ),
        ],
        if (detail?.partial == true && detail?.partialReason != null) ...[
          const SizedBox(height: 10),
          Padding(
            padding: const EdgeInsets.symmetric(horizontal: 4),
            child: Text(
              '部分同步提示：${sanitizePlainText(detail!.partialReason)}',
              style: theme.textTheme.bodySmall?.copyWith(color: colors.warning),
            ),
          ),
        ],
        const SizedBox(height: 14),
        Row(
          children: [
            Expanded(
              child: OutlinedButton.icon(
                key: const ValueKey('inspector-refresh-btn'),
                onPressed: widget.controller.loadingDetail ? null : widget.controller.refreshSelectedTaskDetail,
                icon: const Icon(AppIcons.refresh, size: 15),
                label: Text(widget.controller.loadingDetail ? '同步中…' : '刷新详情'),
              ),
            ),
          ],
        ),
        const SizedBox(height: 10),
        Padding(
          padding: const EdgeInsets.symmetric(horizontal: 4),
          child: Text(
            sanitizePlainText(openHint.actionNote, '审批确认请在原软件内完成，本工作台不模拟审批提交。'),
            style: theme.textTheme.bodySmall?.copyWith(color: colors.textTertiary, height: 1.5),
          ),
        ),
      ],
    );
  }

  Widget _buildEnvironmentTab({
    required BuildContext context,
    required WorkbenchTaskItem task,
    required WorkbenchTaskDetail? detail,
    required String runtimeLabel,
    required WorkbenchOpenHint openHint,
    required ThemeData theme,
    required DshColors colors,
  }) {
    final workspace = sanitizePlainText(detail?.workspace ?? task.workspace).trim();
    final scope = sanitizePlainText(detail?.scope ?? task.scope).trim();
    final runId = sanitizePlainText(task.runId).trim();
    final turnId = sanitizePlainText(task.turnId).trim();

    return GlassSurface(
      tier: GlassTier.card,
      borderRadius: AppShape.radiusLg,
      padding: const EdgeInsets.fromLTRB(16, 15, 16, 10),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          _MetaRow(label: '会话 ID', value: task.id, mono: true),
          _MetaRow(label: '唯一标识', value: task.identityKey, mono: true),
          _MetaRow(label: '运行环境', value: runtimeLabel.isNotEmpty ? runtimeLabel : '默认本机'),
          if (scope.isNotEmpty) _MetaRow(label: '作用域 (scope)', value: scope, mono: true),
          if (runId.isNotEmpty) _MetaRow(label: '运行轮次 (runId)', value: runId, mono: true),
          if (turnId.isNotEmpty) _MetaRow(label: '回合标识 (turnId)', value: turnId, mono: true),
          if (workspace.isNotEmpty) ...[
            _MetaRow(label: '工作区路径', value: workspace, mono: true),
            Align(
              alignment: Alignment.centerLeft,
              child: TextButton.icon(
                onPressed: () => _copyText(workspace),
                icon: const Icon(AppIcons.copy, size: 14),
                label: const Text('复制工作区路径'),
              ),
            ),
          ],
          _MetaRow(label: '目标原应用', value: '${openHint.app} (${sanitizePlainText(openHint.label)})'),
        ],
      ),
    );
  }
}

/// Trajectory step row faithfully ported from upstream `SpanTile` + `TimelineBar`
/// in `app/lib/ui/chat/trajectory_sheet.dart`.
class _TraceStepRow extends StatelessWidget {
  const _TraceStepRow({
    required this.step,
    required this.index,
    required this.totalSteps,
    required this.turnStart,
    required this.effectiveTurnMs,
    required this.visible,
  });

  final WorkbenchTraceStep step;
  final int index;
  final int totalSteps;
  final DateTime? turnStart;
  final int effectiveTurnMs;
  final bool visible;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final colors = DshColors.of(context);
    final waiting = step.status == 'waiting' || step.category == 'approval' || step.category == 'question';
    final failed = step.status == 'failed' || step.kind == 'error';
    final running = step.status == 'running';
    final interrupted = step.status == 'interrupted';

    final (IconData icon, Color bg, Color fg, Color barColor) = _glyphStyle(context);

    // Compute honest timeline start/length proportions ONLY from real duration/timestamps or step progressFraction.
    double startFrac = 0.0;
    double lengthFrac = 0.0;
    bool hasBarMeasurement = false;

    if (running) {
      hasBarMeasurement = true;
      startFrac = totalSteps > 1 ? (index / totalSteps).clamp(0.0, 0.72) : 0.0;
      lengthFrac = step.progressFraction ?? (1.0 - startFrac).clamp(0.24, 0.65);
    } else if (step.progressFraction != null) {
      hasBarMeasurement = true;
      startFrac = 0.0;
      lengthFrac = step.progressFraction!.clamp(0.04, 1.0);
    } else if (step.durationMs != null && step.durationMs! >= 0 && effectiveTurnMs > 0) {
      hasBarMeasurement = true;
      final stepStart = parseFlexibleDateTime(step.startedAt);
      if (turnStart != null && stepStart != null) {
        final offsetMs = math.max(0, stepStart.difference(turnStart!).inMilliseconds);
        startFrac = (offsetMs / effectiveTurnMs).clamp(0.0, 0.94);
      } else if (totalSteps > 1) {
        startFrac = (index / totalSteps).clamp(0.0, 0.88);
      }
      lengthFrac = (step.durationMs! / effectiveTurnMs).clamp(0.03, 1.0 - startFrac);
    } else {
      // Subtle positional marker on the track without claiming fake duration.
      hasBarMeasurement = true;
      startFrac = totalSteps > 1 ? (index / totalSteps).clamp(0.0, 0.86) : 0.0;
      lengthFrac = (1.0 / math.max(totalSteps, 3)).clamp(0.08, 0.22);
    }

    Widget timeWidget() {
      final style = AppType.tabular(
        theme.textTheme.labelSmall!.copyWith(
          fontSize: 12,
          color: waiting
              ? colors.warning
              : failed
              ? colors.danger
              : scheme.onSurfaceVariant,
        ),
      );
      if (running && step.startedAt != null) {
        return LiveElapsedTimer(
          active: true,
          visible: visible,
          startedAt: step.startedAt,
          fallbackElapsedMs: step.durationMs,
          builder: (context, elapsed) => Text(
            elapsed != null ? formatElapsedClock(elapsed) : '进行中',
            style: style,
          ),
        );
      }
      if (step.durationMs != null && step.durationMs! >= 0) {
        return Text(formatDurationSpan(Duration(milliseconds: step.durationMs!)), style: style);
      }
      if (running) return Text('进行中', style: style);
      if (waiting) return Text('等待中', style: style);
      if (failed) return Text('失败', style: style);
      if (interrupted) return Text('已中断', style: style);
      final ts = parseFlexibleDateTime(step.endedAt ?? step.startedAt);
      if (ts != null) {
        final hh = ts.hour.toString().padLeft(2, '0');
        final mm = ts.minute.toString().padLeft(2, '0');
        return Text('$hh:$mm', style: style);
      }
      return const SizedBox.shrink();
    }

    Widget row = Padding(
      padding: EdgeInsets.fromLTRB(waiting ? 8 : 16, 11, waiting ? 8 : 16, 11),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          SizedBox.square(
            dimension: 24,
            child: DecoratedBox(
              decoration: ShapeDecoration(
                color: bg,
                shape: RoundedSuperellipseBorder(borderRadius: BorderRadius.circular(7.5)),
              ),
              child: Center(child: Icon(icon, size: 14, color: fg)),
            ),
          ),
          const SizedBox(width: 9),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                Row(
                  crossAxisAlignment: CrossAxisAlignment.center,
                  children: [
                    Expanded(
                      child: Text(
                        sanitizePlainText(step.title, '执行步骤'),
                        maxLines: 2,
                        overflow: TextOverflow.ellipsis,
                        style: theme.textTheme.bodyMedium?.copyWith(
                          fontSize: 13.5,
                          height: 1.32,
                          color: waiting
                              ? colors.warning
                              : failed
                              ? colors.danger
                              : scheme.onSurface,
                        ),
                      ),
                    ),
                    const SizedBox(width: 8),
                    if (failed) ...[
                      Icon(AppIcons.failed, size: 13.5, color: colors.danger),
                      const SizedBox(width: 3),
                    ],
                    timeWidget(),
                  ],
                ),
                if (hasBarMeasurement) ...[
                  const SizedBox(height: 8),
                  SizedBox(
                    height: 3.5,
                    child: CustomPaint(
                      painter: _TraceTimelineBarPainter(
                        start: startFrac,
                        length: lengthFrac,
                        color: barColor,
                        track: scheme.onSurface.withValues(alpha: 0.06),
                        open: running,
                      ),
                      size: Size.infinite,
                    ),
                  ),
                ],
              ],
            ),
          ),
        ],
      ),
    );

    if (waiting) {
      row = Container(
        margin: const EdgeInsets.symmetric(horizontal: 8, vertical: 2),
        decoration: ShapeDecoration(
          color: colors.warningContainer.withValues(alpha: 0.42),
          shape: const SquircleBorder(borderRadius: AppShape.radiusMd),
        ),
        child: row,
      );
    }

    return row;
  }

  (IconData, Color, Color, Color) _glyphStyle(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    final colors = DshColors.of(context);
    if (step.status == 'failed' || step.kind == 'error') {
      return (AppIcons.failed, colors.dangerContainer, colors.onDangerContainer, colors.danger);
    }
    if (step.status == 'waiting' || step.category == 'approval') {
      return (AppIcons.approval, colors.warningContainer, colors.onWarningContainer, colors.warning);
    }
    if (step.category == 'question') {
      return (AppIcons.question, colors.warningContainer, colors.onWarningContainer, colors.warning);
    }
    return switch (step.category) {
      'read' => (AppIcons.readFile, colors.infoContainer, colors.onInfoContainer, colors.info),
      'edit' => (AppIcons.editFile, colors.warningContainer, colors.onWarningContainer, colors.warning),
      'command' => (AppIcons.terminal, colors.identity[6], colors.onIdentity[6], colors.success),
      'search' => (AppIcons.search, colors.infoContainer, colors.onInfoContainer, colors.info),
      'plan' => (AppIcons.plan, colors.successContainer, colors.onSuccessContainer, colors.success),
      'reply' => (AppIcons.reply, scheme.primaryContainer, scheme.onPrimaryContainer, scheme.primary),
      _ => (
        step.kind == 'plan'
            ? AppIcons.plan
            : step.kind == 'reply'
            ? AppIcons.reply
            : AppIcons.step,
        scheme.primaryContainer,
        scheme.onPrimaryContainer,
        scheme.primary,
      ),
    };
  }
}

class _TraceTimelineBarPainter extends CustomPainter {
  const _TraceTimelineBarPainter({
    required this.start,
    required this.length,
    required this.color,
    required this.track,
    required this.open,
  });

  final double start;
  final double length;
  final Color color;
  final Color track;
  final bool open;

  @override
  void paint(Canvas canvas, Size size) {
    final radius = Radius.circular(size.height / 2);
    canvas.drawRRect(RRect.fromRectAndRadius(Offset.zero & size, radius), Paint()..color = track);
    final width = size.width;
    if (width <= 0) return;
    final left = (start.clamp(0.0, 1.0) * width).clamp(0.0, math.max(0.0, width - 3)).toDouble();
    final barWidth = math.max(3.0, length.clamp(0.0, 1.0) * width);
    final right = math.min(width, left + barWidth);
    final rect = Rect.fromLTRB(left, 0, right, size.height);
    final rrect = RRect.fromRectAndRadius(rect, radius);
    canvas.save();
    canvas.clipRRect(rrect);
    if (open) {
      canvas.drawRect(
        rect,
        Paint()..shader = LinearGradient(colors: [color, color.withValues(alpha: 0.20)]).createShader(rect),
      );
    } else {
      canvas.drawRect(rect, Paint()..color = color);
    }
    canvas.restore();
  }

  @override
  bool shouldRepaint(_TraceTimelineBarPainter old) =>
      old.start != start ||
      old.length != length ||
      old.color != color ||
      old.track != track ||
      old.open != open;
}

class _MetaRow extends StatelessWidget {
  const _MetaRow({required this.label, required this.value, this.mono = false});

  final String label;
  final String value;
  final bool mono;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final colors = DshColors.of(context);
    return Padding(
      padding: const EdgeInsets.only(bottom: 10),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(label, style: theme.textTheme.labelSmall?.copyWith(color: colors.textTertiary, fontSize: 11)),
          const SizedBox(height: 2),
          SelectableText(
            value,
            style: mono
                ? AppType.mono(size: 11.5, color: theme.colorScheme.onSurface)
                : theme.textTheme.bodySmall?.copyWith(color: theme.colorScheme.onSurface, fontSize: 13),
          ),
        ],
      ),
    );
  }
}
