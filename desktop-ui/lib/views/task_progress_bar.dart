// Adapted from https://github.com/ccch1mneyyy/dsh-Go (commit 8d197d8a9f0f77bdcaf953cc5c05e514425a1032)
// Source: app/lib/ui/chat/widgets/activity_strip.dart, app/lib/ui/chat/dock/dock_pill.dart,
// app/lib/ui/chat/widgets/live_clock.dart (GNU AGPL-3.0 in desktop-ui/LICENSE).
// Modified 2026-12-29 for AgentRelay Desktop UI: trustworthy live elapsed timer (pauses when hidden,
// zero leaked timers), thin 36px chrome-glass task bar above floating composer, determinate progress
// ONLY when real explicit plan/checklist steps exist (never fake time-derived percentages).

import 'dart:async';

import 'package:flutter/material.dart';

import '../models/workbench_models.dart';
import '../state/workbench_semantics.dart';
import '../theme/theme.dart';
import 'brand_mark.dart';

/// Ticks once per second ONLY while [active] && [visible] && [startedAt] != null.
/// Automatically stops when hidden/paused/completed/disposed so zero timers leak.
class LiveElapsedTimer extends StatefulWidget {
  const LiveElapsedTimer({
    super.key,
    required this.active,
    required this.visible,
    required this.startedAt,
    this.fallbackElapsedMs,
    required this.builder,
  });

  final bool active;
  final bool visible;
  final String? startedAt;
  final int? fallbackElapsedMs;
  final Widget Function(BuildContext context, Duration? elapsed) builder;

  @override
  State<LiveElapsedTimer> createState() => _LiveElapsedTimerState();
}

class _LiveElapsedTimerState extends State<LiveElapsedTimer> {
  Timer? _timer;
  DateTime? _parsedStart;

  bool get _shouldTick => widget.active && widget.visible && _parsedStart != null;

  @override
  void initState() {
    super.initState();
    _parsedStart = parseFlexibleDateTime(widget.startedAt);
    _syncTimer();
  }

  @override
  void didUpdateWidget(LiveElapsedTimer oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.startedAt != widget.startedAt) {
      _parsedStart = parseFlexibleDateTime(widget.startedAt);
    }
    if (oldWidget.active != widget.active ||
        oldWidget.visible != widget.visible ||
        oldWidget.startedAt != widget.startedAt) {
      _syncTimer();
    }
  }

  void _syncTimer() {
    if (_shouldTick) {
      _timer ??= Timer.periodic(const Duration(seconds: 1), (_) {
        if (mounted) setState(() {});
      });
    } else {
      _timer?.cancel();
      _timer = null;
    }
  }

  @override
  void dispose() {
    _timer?.cancel();
    _timer = null;
    super.dispose();
  }

  Duration? _computeElapsed() {
    final start = _parsedStart;
    if (widget.active && start != null) {
      final diff = DateTime.now().difference(start);
      return diff.isNegative ? Duration.zero : diff;
    }
    if (widget.fallbackElapsedMs != null && widget.fallbackElapsedMs! >= 0) {
      return Duration(milliseconds: widget.fallbackElapsedMs!);
    }
    return null;
  }

  @override
  Widget build(BuildContext context) => widget.builder(context, _computeElapsed());
}

/// Thin 36px floating chrome-glass task progress strip positioned 6px directly above the
/// floating composer (matching DSH-Go-01-chat-1280-light.png / dark.png `x297..908, y694..730`).
class TaskProgressBar extends StatelessWidget {
  const TaskProgressBar({
    super.key,
    required this.progress,
    required this.rawState,
    required this.visible,
    this.onTap,
  });

  final WorkbenchTaskProgress progress;
  final String rawState;
  final bool visible;
  final VoidCallback? onTap;

  static const double height = 36.0;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final colors = DshColors.of(context);

    final isWaiting = progress.mode == 'waiting' ||
        rawState == 'waiting_approval' ||
        rawState == 'waiting_question';
    final isFailed = progress.mode == 'failed' || rawState == 'failed';
    final isInterrupted = progress.mode == 'interrupted' || rawState == 'interrupted';
    final isStale = progress.stale && !progress.active;
    final isBackground = progress.isBackground;

    final Color accentColor = isFailed
        ? colors.danger
        : (isWaiting || isInterrupted || isStale)
        ? colors.warning
        : isBackground
        ? scheme.tertiary
        : scheme.primary;

    final rawStep = sanitizePlainText(progress.currentStep).trim();
    final fallbackLabel = isFailed
        ? '执行失败'
        : isInterrupted
        ? '已中断'
        : isWaiting
        ? (rawState == 'waiting_question' ? '等待回答' : '等待审批')
        : isBackground
        ? '后台运行中'
        : isStale
        ? '状态待核实'
        : '运行中';
    final displayStep = rawStep.isNotEmpty
        ? (isBackground && !rawStep.contains('后台') ? '后台 · $rawStep' : rawStep)
        : fallbackLabel;

    final Widget leadingGlyph = isFailed
        ? Icon(AppIcons.failed, size: 15, color: colors.danger)
        : isInterrupted
        ? Icon(AppIcons.interrupted, size: 15, color: colors.warning)
        : isWaiting
        ? Icon(
            rawState == 'waiting_question' ? AppIcons.question : AppIcons.approval,
            size: 15,
            color: colors.warning,
          )
        : isBackground
        ? Icon(AppIcons.background, size: 15, color: scheme.tertiary)
        : StatusDot(color: accentColor, size: 7);

    final statusTag = isFailed
        ? '失败'
        : isInterrupted
        ? '已中断'
        : isWaiting
        ? (rawState == 'waiting_question' ? '待回答' : '待审批')
        : isBackground
        ? '后台'
        : isStale
        ? '待核实'
        : '进行中';

    final glass = GlassSurface(
      key: const ValueKey('task-progress-bar'),
      tier: GlassTier.chrome,
      stadium: true,
      onTap: onTap,
      child: ConstrainedBox(
        constraints: const BoxConstraints(minHeight: height),
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 6),
          child: Row(
            children: [
              SizedBox.square(
                dimension: 18,
                child: Center(child: leadingGlyph),
              ),
              const SizedBox(width: 8),
              Expanded(
                child: Text(
                  displayStep,
                  maxLines: 1,
                  softWrap: false,
                  overflow: TextOverflow.ellipsis,
                  style: theme.textTheme.labelMedium?.copyWith(
                    fontSize: 12.5,
                    fontWeight: FontWeight.w500,
                    color: isFailed
                        ? colors.danger
                        : isWaiting
                        ? colors.warning
                        : scheme.onSurface,
                    height: 1.3,
                  ),
                ),
              ),
              LiveElapsedTimer(
                active: progress.active,
                visible: visible,
                startedAt: progress.startedAt,
                fallbackElapsedMs: progress.elapsedMs,
                builder: (context, elapsed) {
                  if (elapsed == null) return const SizedBox.shrink();
                  final text = progress.active ? formatElapsedClock(elapsed) : formatDurationSpan(elapsed);
                  return Padding(
                    padding: const EdgeInsets.only(left: 10),
                    child: Text(
                      text,
                      key: const ValueKey('task-progress-elapsed'),
                      style: AppType.tabular(
                        theme.textTheme.labelSmall!.copyWith(
                          fontSize: 12,
                          color: isWaiting ? colors.warning : colors.textTertiary,
                        ),
                      ),
                    ),
                  );
                },
              ),
              Container(
                width: 0.5,
                height: 14,
                margin: const EdgeInsets.symmetric(horizontal: 10),
                color: scheme.outlineVariant.withValues(alpha: 0.8),
              ),
              if (progress.isDeterminate)
                _DeterminateMiniProgress(
                  done: progress.completedSteps!,
                  total: progress.totalSteps!,
                  color: progress.completedSteps! >= progress.totalSteps! ? colors.success : scheme.primary,
                )
              else if (progress.active)
                _IndeterminateMiniStatus(
                  label: statusTag,
                  color: accentColor,
                )
              else
                Text(
                  statusTag,
                  style: theme.textTheme.labelSmall?.copyWith(
                    fontSize: 12,
                    fontWeight: FontWeight.w500,
                    color: accentColor,
                  ),
                ),
            ],
          ),
        ),
      ),
    );

    return Semantics(
      button: onTap != null,
      label: '$displayStep $statusTag',
      hint: '点击查看右侧轨迹详情',
      child: Tooltip(
        message: '查看本轮轨迹',
        waitDuration: const Duration(milliseconds: 500),
        child: glass,
      ),
    );
  }
}

/// Exact upstream `TodoProgress` look: `进度 4/5` + 30×3 pill bar.
class _DeterminateMiniProgress extends StatelessWidget {
  const _DeterminateMiniProgress({
    required this.done,
    required this.total,
    required this.color,
  });

  final int done;
  final int total;
  final Color color;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final colors = DshColors.of(context);
    final fraction = total <= 0 ? 0.0 : (done / total).clamp(0.0, 1.0);
    return Row(
      mainAxisSize: MainAxisSize.min,
      children: [
        Text(
          '进度 $done/$total',
          key: const ValueKey('task-progress-determinate-label'),
          style: AppType.tabular(
            theme.textTheme.labelSmall!.copyWith(fontSize: 12, color: colors.textTertiary),
          ),
        ),
        const SizedBox(width: 7),
        Container(
          width: 30,
          height: 3,
          alignment: Alignment.centerLeft,
          decoration: ShapeDecoration(
            color: scheme.onSurface.withValues(alpha: 0.10),
            shape: const StadiumBorder(),
          ),
          child: FractionallySizedBox(
            widthFactor: fraction,
            child: DecoratedBox(
              decoration: ShapeDecoration(color: color, shape: const StadiumBorder()),
              child: const SizedBox(height: 3),
            ),
          ),
        ),
      ],
    );
  }
}

/// Calm honest indeterminate indicator (NEVER invents a percentage from elapsed time!).
class _IndeterminateMiniStatus extends StatelessWidget {
  const _IndeterminateMiniStatus({
    required this.label,
    required this.color,
  });

  final String label;
  final Color color;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final colors = DshColors.of(context);
    return Row(
      mainAxisSize: MainAxisSize.min,
      children: [
        Text(
          label,
          key: const ValueKey('task-progress-indeterminate-label'),
          style: theme.textTheme.labelSmall?.copyWith(fontSize: 12, color: colors.textTertiary),
        ),
        const SizedBox(width: 7),
        SizedBox(
          width: 28,
          height: 3,
          child: ClipRRect(
            borderRadius: BorderRadius.circular(999),
            child: Stack(
              fit: StackFit.expand,
              children: [
                ColoredBox(color: scheme.onSurface.withValues(alpha: 0.10)),
                FractionallySizedBox(
                  alignment: Alignment.centerLeft,
                  widthFactor: 0.58,
                  child: DecoratedBox(
                    decoration: BoxDecoration(
                      borderRadius: BorderRadius.circular(999),
                      gradient: LinearGradient(
                        colors: [color, color.withValues(alpha: 0.22)],
                      ),
                    ),
                  ),
                ),
              ],
            ),
          ),
        ),
      ],
    );
  }
}
