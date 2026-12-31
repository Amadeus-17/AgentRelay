// Pure semantic helpers for AgentRelay Desktop Workbench.
// Faithfully enforces all verified data invariants from gateway/src/workbench/state.ts:
// - Mutually exclusive runningCount (foreground) + backgroundCount -> totalActive
// - Partial/offline providers NEVER report unqualified exact "0"
// - completed ONLY when hasExplicitCompletion == true
// - unknown NEVER rewritten to "空闲" (genuine idle kept separate)
// - waitReason NEVER duplicated on the same row/card
// - Monotonic DetailRequestTracker (D03)

import 'dart:math' as math;

import 'package:flutter/foundation.dart';

import '../models/workbench_models.dart';

enum SemanticTone { danger, warning, active, violet, info, success, neutral, muted }

@immutable
class StateDisplayMeta {
  const StateDisplayMeta({
    required this.label,
    required this.tone,
    required this.glyph,
  });

  final String label;
  final SemanticTone tone;
  final String glyph;
}

@immutable
class ProviderMetricsDisplay {
  const ProviderMetricsDisplay({
    required this.totalActive,
    required this.needsMeText,
    required this.runningText,
    this.runningSubText,
    required this.loadedText,
    required this.isUnverified,
  });

  final int totalActive;
  final String needsMeText;
  final String runningText;
  final String? runningSubText;
  final String loadedText;
  final bool isUnverified;
}

@immutable
class DeduplicatedTaskCopy {
  const DeduplicatedTaskCopy({required this.preview, required this.waitLine});

  final String preview;
  final String waitLine;
}

@immutable
class PartialAlertSummary {
  const PartialAlertSummary({
    required this.hasIssues,
    required this.gatewayOffline,
    required this.messages,
    required this.degradedProviders,
  });

  final bool hasIssues;
  final bool gatewayOffline;
  final List<String> messages;
  final List<WorkbenchProviderSummary> degradedProviders;
}

@immutable
class RecencyBucket {
  const RecencyBucket({required this.label, required this.tasks});

  final String label;
  final List<WorkbenchTaskItem> tasks;
}

String sanitizePlainText(Object? input, [String fallback = '']) {
  if (input == null) return fallback;
  final s = input.toString().replaceAll('\u0000', '');
  return s.isEmpty ? fallback : s;
}

/// Returns true when [provider] comes from a status-only probe (such as `/network/read`)
/// that intentionally skips loading task lists rather than reflecting a degraded/failing provider.
bool isStatusOnlyProviderProbe(WorkbenchProviderSummary? provider) =>
    provider != null &&
    provider.partial &&
    provider.totalLoaded == 0 &&
    provider.partialReason == '仅检查连接，未读取任务。';

/// Computes accurate provider metrics where foreground `runningCount` and background-only
/// `backgroundCount` are mutually exclusive.
ProviderMetricsDisplay formatProviderMetrics(
  WorkbenchProviderSummary provider, {
  required bool gatewayOnline,
}) {
  final totalActive = provider.runningCount + provider.backgroundCount;
  final isOfflineOrError = !gatewayOnline || provider.status == 'offline' || provider.status == 'error';
  final isPartial = provider.partial || (provider.error?.isNotEmpty ?? false) || isOfflineOrError;

  final needsMeText = provider.needsMeCount > 0
      ? (isPartial ? '${provider.needsMeCount}+' : '${provider.needsMeCount}')
      : (isPartial ? '待核实' : '0');

  final runningText = totalActive > 0
      ? (isPartial ? '$totalActive+' : '$totalActive')
      : (isPartial ? '待核实' : '0');

  final runningSubText = provider.backgroundCount > 0 ? '（后台 ${provider.backgroundCount}）' : null;

  final loadedText = provider.totalLoaded > 0
      ? (isPartial ? '${provider.totalLoaded}+' : '${provider.totalLoaded}')
      : (isPartial ? '部分同步' : '0');

  return ProviderMetricsDisplay(
    totalActive: totalActive,
    needsMeText: needsMeText,
    runningText: runningText,
    runningSubText: runningSubText,
    loadedText: loadedText,
    isUnverified: isPartial,
  );
}

StateDisplayMeta getStateDisplayMeta(String rawState, {String? fallbackLabel}) {
  final state = rawState.trim().toLowerCase();
  final trimmedFallback = fallbackLabel?.trim() ?? '';
  if (state == 'idle') {
    return StateDisplayMeta(
      label: trimmedFallback.isNotEmpty ? trimmedFallback : '空闲',
      tone: SemanticTone.neutral,
      glyph: '○',
    );
  }
  if (state == 'unknown') {
    if (trimmedFallback == '空闲') {
      return const StateDisplayMeta(label: '空闲', tone: SemanticTone.neutral, glyph: '○');
    }
    return StateDisplayMeta(
      label: trimmedFallback.isNotEmpty ? trimmedFallback : '未知',
      tone: SemanticTone.neutral,
      glyph: '?',
    );
  }
  return switch (state) {
    'waiting_approval' => const StateDisplayMeta(label: '待审批', tone: SemanticTone.danger, glyph: '!'),
    'waiting_question' => const StateDisplayMeta(label: '待回答', tone: SemanticTone.warning, glyph: '?'),
    'running' => const StateDisplayMeta(label: '运行中', tone: SemanticTone.active, glyph: '●'),
    'background_running' => const StateDisplayMeta(label: '后台运行', tone: SemanticTone.violet, glyph: '◎'),
    'queued' => const StateDisplayMeta(label: '排队中', tone: SemanticTone.info, glyph: '◷'),
    'accepted' => const StateDisplayMeta(label: '已接收', tone: SemanticTone.info, glyph: '▸'),
    'completed' => const StateDisplayMeta(label: '已完成', tone: SemanticTone.success, glyph: '✓'),
    'failed' => const StateDisplayMeta(label: '失败', tone: SemanticTone.danger, glyph: '✕'),
    'interrupted' => const StateDisplayMeta(label: '已中断', tone: SemanticTone.warning, glyph: '■'),
    'stale_unverified' => const StateDisplayMeta(label: '待核实', tone: SemanticTone.warning, glyph: '▲'),
    'offline' => const StateDisplayMeta(label: '离线', tone: SemanticTone.muted, glyph: '◌'),
    _ => StateDisplayMeta(
      label: trimmedFallback.isNotEmpty ? trimmedFallback : '未知',
      tone: SemanticTone.neutral,
      glyph: '?',
    ),
  };
}

/// Guarantees semantic integrity:
/// - waiting_approval / waiting_question -> needsMe
/// - running / background_running / queued / accepted -> running
/// - completed ONLY counts as completed when hasExplicitCompletion == true
/// - unknown / offline / stale_unverified / failed / interrupted NEVER masquerade as completed
WorkbenchTaskGroup resolveEffectiveTaskGroup(WorkbenchTaskItem task) {
  switch (task.state) {
    case WorkbenchTaskState.waitingApproval:
    case WorkbenchTaskState.waitingQuestion:
      return WorkbenchTaskGroup.needsMe;
    case WorkbenchTaskState.running:
    case WorkbenchTaskState.backgroundRunning:
    case WorkbenchTaskState.queued:
    case WorkbenchTaskState.accepted:
      return WorkbenchTaskGroup.running;
    case WorkbenchTaskState.completed:
      return task.hasExplicitCompletion ? WorkbenchTaskGroup.completed : WorkbenchTaskGroup.idle;
    case WorkbenchTaskState.failed:
    case WorkbenchTaskState.interrupted:
      return task.group == WorkbenchTaskGroup.needsMe ? WorkbenchTaskGroup.needsMe : WorkbenchTaskGroup.idle;
    case WorkbenchTaskState.staleUnverified:
    case WorkbenchTaskState.unknown:
    case WorkbenchTaskState.offline:
      return WorkbenchTaskGroup.idle;
  }
}

bool isExplicitlyCompleted(WorkbenchTaskItem task) =>
    task.state == WorkbenchTaskState.completed && task.hasExplicitCompletion;

int _statePriority(WorkbenchTaskState s) => switch (s) {
  WorkbenchTaskState.waitingApproval => 1,
  WorkbenchTaskState.waitingQuestion => 2,
  WorkbenchTaskState.running => 3,
  WorkbenchTaskState.backgroundRunning => 4,
  WorkbenchTaskState.accepted => 5,
  WorkbenchTaskState.queued => 6,
  WorkbenchTaskState.failed => 7,
  WorkbenchTaskState.interrupted => 8,
  WorkbenchTaskState.completed => 9,
  WorkbenchTaskState.staleUnverified => 10,
  WorkbenchTaskState.unknown => 11,
  WorkbenchTaskState.offline => 12,
};

DateTime? parseFlexibleDateTime(Object? raw) {
  if (raw == null) return null;
  if (raw is int) {
    if (raw <= 0) return null;
    final ms = raw < 100000000000 ? raw * 1000 : raw;
    return DateTime.fromMillisecondsSinceEpoch(ms, isUtc: true).toLocal();
  }
  if (raw is num) {
    final i = raw.toInt();
    if (i <= 0) return null;
    return DateTime.fromMillisecondsSinceEpoch(i, isUtc: true).toLocal();
  }
  final s = raw.toString().trim();
  if (s.isEmpty) return null;
  final asInt = int.tryParse(s);
  if (asInt != null && asInt > 0) {
    final ms = asInt < 100000000000 ? asInt * 1000 : asInt;
    return DateTime.fromMillisecondsSinceEpoch(ms, isUtc: true).toLocal();
  }
  return DateTime.tryParse(s)?.toLocal();
}

int _parseMs(String? value) => parseFlexibleDateTime(value)?.millisecondsSinceEpoch ?? 0;

List<WorkbenchTaskItem> sortTasksForDisplay(Iterable<WorkbenchTaskItem> tasks) {
  final copy = tasks.toList();
  copy.sort((a, b) {
    final pDiff = _statePriority(a.state).compareTo(_statePriority(b.state));
    if (pDiff != 0) return pDiff;
    final tDiff = _parseMs(b.updatedAt ?? b.lastActivityAt).compareTo(_parseMs(a.updatedAt ?? a.lastActivityAt));
    if (tDiff != 0) return tDiff;
    return a.identityKey.compareTo(b.identityKey);
  });
  return copy;
}

bool matchesTaskQuery(WorkbenchTaskItem task, String rawQuery) {
  final q = rawQuery.trim().toLowerCase();
  if (q.isEmpty) return true;
  final haystack = [
    task.title,
    task.project,
    task.summary,
    task.latestStep ?? '',
    task.waitReason ?? '',
    task.runtimeLabel ?? '',
    task.scope ?? '',
    task.agent.label,
  ].join('\n').toLowerCase();
  return haystack.contains(q);
}

List<WorkbenchTaskItem> filterTasks(
  List<WorkbenchTaskItem> tasks, {
  required TaskListFilter statusFilter,
  WorkbenchAgent? agentFilter,
  required String query,
}) {
  final filtered = tasks.where((task) {
    if (agentFilter != null && task.agent != agentFilter) return false;
    if (!matchesTaskQuery(task, query)) return false;
    final group = resolveEffectiveTaskGroup(task);
    return switch (statusFilter) {
      TaskListFilter.all => true,
      TaskListFilter.needsMe => group == WorkbenchTaskGroup.needsMe,
      TaskListFilter.running => group == WorkbenchTaskGroup.running,
      TaskListFilter.completed => isExplicitlyCompleted(task),
    };
  });
  return sortTasksForDisplay(filtered);
}

/// Groups sidebar tasks in DSH Go style: urgent needs-me first, then by recency (今天 / 昨天 / 本周 / 更早).
List<RecencyBucket> groupTasksForSidebar(List<WorkbenchTaskItem> tasks, {DateTime? now}) {
  final ref = now ?? DateTime.now();
  final todayStart = DateTime(ref.year, ref.month, ref.day);
  final yesterdayStart = todayStart.subtract(const Duration(days: 1));
  final weekStart = todayStart.subtract(const Duration(days: 7));

  final needsMe = <WorkbenchTaskItem>[];
  final today = <WorkbenchTaskItem>[];
  final yesterday = <WorkbenchTaskItem>[];
  final thisWeek = <WorkbenchTaskItem>[];
  final earlier = <WorkbenchTaskItem>[];

  for (final task in tasks) {
    if (resolveEffectiveTaskGroup(task) == WorkbenchTaskGroup.needsMe) {
      needsMe.add(task);
      continue;
    }
    final ts = parseFlexibleDateTime(task.updatedAt ?? task.lastActivityAt);
    if (ts == null) {
      earlier.add(task);
    } else if (!ts.isBefore(todayStart)) {
      today.add(task);
    } else if (!ts.isBefore(yesterdayStart)) {
      yesterday.add(task);
    } else if (!ts.isBefore(weekStart)) {
      thisWeek.add(task);
    } else {
      earlier.add(task);
    }
  }

  return [
    if (needsMe.isNotEmpty) RecencyBucket(label: '需我处理', tasks: needsMe),
    if (today.isNotEmpty) RecencyBucket(label: '今天', tasks: today),
    if (yesterday.isNotEmpty) RecencyBucket(label: '昨天', tasks: yesterday),
    if (thisWeek.isNotEmpty) RecencyBucket(label: '本周', tasks: thisWeek),
    if (earlier.isNotEmpty) RecencyBucket(label: '更早', tasks: earlier),
  ];
}

String _compactKey(String text) => text.trim().replaceAll(RegExp(r'\s+'), ' ').toLowerCase();

/// Deduplicates preview vs waitReason so identical text is NEVER rendered twice.
DeduplicatedTaskCopy buildDeduplicatedTaskCopy({
  String? latestStep,
  String? summary,
  String? waitReason,
  int pendingApprovals = 0,
  int pendingQuestions = 0,
}) {
  final reason = sanitizePlainText(waitReason).trim();
  final step = sanitizePlainText(latestStep).trim();
  final sum = sanitizePlainText(summary).trim();

  final parts = <String>[];
  if (pendingApprovals > 0) parts.add('$pendingApprovals 项待审批');
  if (pendingQuestions > 0) parts.add('$pendingQuestions 项待回答');
  if (reason.isNotEmpty) {
    final normReason = _compactKey(reason);
    final covered = parts.any((p) {
      final np = _compactKey(p);
      return np == normReason || np.contains(normReason);
    });
    if (!covered) parts.add(reason);
  }
  final waitLine = parts.join(' · ');

  var preview = step.isNotEmpty ? step : sum;
  if (preview.isNotEmpty && reason.isNotEmpty) {
    final np = _compactKey(preview);
    final nr = _compactKey(reason);
    if (np == nr || nr.contains(np)) {
      preview = (sum.isNotEmpty && _compactKey(sum) != nr && !nr.contains(_compactKey(sum))) ? sum : '';
    }
  }
  if (preview.isNotEmpty && waitLine.isNotEmpty) {
    final np = _compactKey(preview);
    final nw = _compactKey(waitLine);
    if (np == nw || nw.contains(np)) {
      preview = '';
    }
  }
  return DeduplicatedTaskCopy(preview: preview, waitLine: waitLine);
}

PartialAlertSummary buildPartialAlertSummary(
  WorkbenchSnapshot? snapshot, {
  required bool gatewayOnline,
  String? gatewayError,
}) {
  final messages = <String>[];
  final degraded = <WorkbenchProviderSummary>[];

  if (!gatewayOnline) {
    final err = gatewayError?.trim() ?? '';
    messages.add(
      err.isNotEmpty
          ? '本机网关离线：$err'
          : '本机网关当前离线，无法刷新实时任务；仍可在“应用与路径”中检查与绑定软件，或直接启动网关。',
    );
  }

  if (snapshot != null) {
    for (final provider in snapshot.providers) {
      final isDegraded = provider.partial ||
          (provider.error?.isNotEmpty ?? false) ||
          provider.status == 'offline' ||
          provider.status == 'error' ||
          provider.status == 'degraded';
      if (isDegraded) {
        degraded.add(provider);
        final detail = provider.error ?? provider.partialReason ?? provider.statusLabel;
        final lastOk = provider.lastSuccessAt != null ? '（上次成功 ${formatClockTime(provider.lastSuccessAt)}）' : '';
        messages.add('${provider.label}：$detail$lastOk');
      }
    }
    for (final w in snapshot.warnings) {
      final trimmed = w.trim();
      if (trimmed.isNotEmpty && !messages.contains(trimmed)) {
        messages.add(trimmed);
      }
    }
  }

  return PartialAlertSummary(
    hasIssues: !gatewayOnline || (snapshot?.partial ?? false) || degraded.isNotEmpty || messages.isNotEmpty,
    gatewayOffline: !gatewayOnline,
    messages: messages,
    degradedProviders: degraded,
  );
}

/// Monotonic sequence tracker for race-free task detail fetching (D03).
class DetailRequestTracker {
  int _seq = 0;
  String? _activeKey;

  int begin(String identityKey) {
    _seq += 1;
    _activeKey = identityKey;
    return _seq;
  }

  bool isCurrent(int seq, String identityKey) => _seq == seq && _activeKey == identityKey;

  void clear() {
    _seq += 1;
    _activeKey = null;
  }

  String? get activeKey => _activeKey;
}

bool isSafeExternalUrl(String url) {
  final trimmed = url.trim();
  if (trimmed.isEmpty) return false;
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) return true;
  final uri = Uri.tryParse(trimmed);
  if (uri == null || !uri.hasScheme) return false;
  return uri.scheme == 'http' || uri.scheme == 'https';
}

String formatClockTime(Object? raw) {
  final dt = parseFlexibleDateTime(raw);
  if (dt == null) return '—';
  final hh = dt.hour.toString().padLeft(2, '0');
  final mm = dt.minute.toString().padLeft(2, '0');
  final ss = dt.second.toString().padLeft(2, '0');
  return '$hh:$mm:$ss';
}

String formatExactDateTime(Object? raw) {
  final dt = parseFlexibleDateTime(raw);
  if (dt == null) return '未知时间';
  final yyyy = dt.year.toString().padLeft(4, '0');
  final mm = dt.month.toString().padLeft(2, '0');
  final dd = dt.day.toString().padLeft(2, '0');
  return '$yyyy-$mm-$dd ${formatClockTime(dt.toIso8601String())}';
}

String formatRelativeTime(Object? raw, {DateTime? now}) {
  final dt = parseFlexibleDateTime(raw);
  if (dt == null) return '未知';
  final ref = now ?? DateTime.now();
  final diffSec = ref.difference(dt).inSeconds;
  if (diffSec < 15) return '刚刚';
  if (diffSec < 60) return '$diffSec 秒前';
  final diffMin = diffSec ~/ 60;
  if (diffMin < 60) return '$diffMin 分钟前';
  final diffHour = diffMin ~/ 60;
  if (diffHour < 24) return '$diffHour 小时前';
  final diffDay = diffHour ~/ 24;
  if (diffDay < 7) return '$diffDay 天前';
  final mm = dt.month.toString().padLeft(2, '0');
  final dd = dt.day.toString().padLeft(2, '0');
  final hh = dt.hour.toString().padLeft(2, '0');
  final min = dt.minute.toString().padLeft(2, '0');
  return '$mm-$dd $hh:$min';
}

/// Binding mode badge label — crystal-clear positive/negative wording (fixes misleading auto-mode errors).
({String label, String kind}) bindingStatusDisplay(AppBindingRecord record) {
  if (record.bindingStatus == 'invalid') return (label: '绑定已失效', kind: 'invalid');
  if (record.bindingStatus == 'valid' && record.mode == 'manual') return (label: '已手动绑定', kind: 'manual');
  if (record.bindingStatus == 'valid' || record.bindingSaved) return (label: '已手动绑定', kind: 'manual');
  if (record.bindingStatus == 'auto') return (label: '自动选择', kind: 'auto');
  return (label: '未绑定', kind: 'missing');
}

/// Resolves honest task progress from detail -> snapshot -> conservative state synthesis.
/// NEVER invents fake percentages or fake determinate step counts from elapsed time.
WorkbenchTaskProgress resolveEffectiveProgress(
  WorkbenchTaskItem task,
  WorkbenchTaskDetail? detail, {
  required bool gatewayOnline,
  bool unverified = false,
}) {
  final rawState = (detail?.rawState ?? task.rawState).trim().toLowerCase();
  if (!gatewayOnline || rawState == 'offline') {
    return const WorkbenchTaskProgress(
      active: false,
      mode: 'offline',
      stale: true,
      note: '本机网关或助手当前离线，实时进展待恢复后同步。',
    );
  }
  final explicit = detail?.progress ?? task.progress;
  if (explicit != null) {
    if (unverified && !explicit.stale) {
      return WorkbenchTaskProgress(
        active: explicit.active,
        mode: explicit.mode,
        currentStep: explicit.currentStep,
        startedAt: explicit.startedAt,
        endedAt: explicit.endedAt,
        elapsedMs: explicit.elapsedMs,
        completedSteps: explicit.completedSteps,
        totalSteps: explicit.totalSteps,
        isBackground: explicit.isBackground,
        stale: true,
        note: explicit.note,
      );
    }
    return explicit;
  }

  final waitReason = sanitizePlainText(detail?.waitReason ?? task.waitReason).trim();
  final step = sanitizePlainText(task.latestStep).trim();
  final isBg = rawState == 'background_running' || task.backgroundRunning;

  return switch (rawState) {
    'running' || 'queued' || 'accepted' => WorkbenchTaskProgress(
      active: true,
      mode: 'indeterminate',
      currentStep: step.isNotEmpty ? step : getStateDisplayMeta(rawState, fallbackLabel: task.stateLabel).label,
      isBackground: false,
      stale: unverified,
    ),
    'background_running' => WorkbenchTaskProgress(
      active: true,
      mode: 'indeterminate',
      currentStep: step.isNotEmpty ? step : sanitizePlainText(task.backgroundState, '后台运行中'),
      isBackground: true,
      stale: unverified,
    ),
    'waiting_approval' || 'waiting_question' => WorkbenchTaskProgress(
      active: true,
      mode: 'waiting',
      currentStep: waitReason.isNotEmpty
          ? waitReason
          : getStateDisplayMeta(rawState, fallbackLabel: task.stateLabel).label,
      isBackground: isBg,
      stale: unverified,
    ),
    'completed' => WorkbenchTaskProgress(
      active: false,
      mode: 'done',
      endedAt: detail?.updatedAt ?? task.updatedAt,
      stale: unverified,
    ),
    'failed' => WorkbenchTaskProgress(
      active: false,
      mode: 'failed',
      currentStep: step.isNotEmpty ? step : '任务执行失败',
      endedAt: detail?.updatedAt ?? task.updatedAt,
      stale: unverified,
    ),
    'interrupted' => WorkbenchTaskProgress(
      active: false,
      mode: 'interrupted',
      currentStep: step.isNotEmpty ? step : '任务已中断',
      endedAt: detail?.updatedAt ?? task.updatedAt,
      stale: unverified,
    ),
    'stale_unverified' => const WorkbenchTaskProgress(
      active: false,
      mode: 'idle',
      stale: true,
      note: '当前状态待核实，请刷新后查看。',
    ),
    _ => WorkbenchTaskProgress(
      active: false,
      mode: 'idle',
      isBackground: isBg,
      stale: unverified,
    ),
  };
}

/// Whether the bottom thin task progress bar should be shown for [progress].
/// Calmly hidden for plain idle/completed threads; visible for active, waiting, failed, interrupted, or stale runs.
bool shouldShowTaskProgressBar(WorkbenchTaskProgress progress) {
  if (progress.active) return true;
  return progress.mode == 'failed' || progress.mode == 'interrupted' || progress.stale && progress.mode != 'offline';
}

/// Resolves safe composer send/stop capabilities for the selected thread.
WorkbenchComposerCapability resolveEffectiveComposerCapability(
  WorkbenchTaskItem task,
  WorkbenchTaskDetail? detail, {
  required bool gatewayOnline,
  bool unverified = false,
}) {
  if (!gatewayOnline) {
    return const WorkbenchComposerCapability(
      canSend: false,
      sendDisabledReason: '本机网关离线，无法发送消息。',
      canStop: false,
      stopDisabledReason: '本机网关离线，无法停止任务。',
    );
  }
  if (unverified) {
    return const WorkbenchComposerCapability(
      canSend: false,
      sendDisabledReason: '当前任务状态待核实，请刷新后再操作。',
      canStop: false,
      stopDisabledReason: '当前任务状态待核实，请刷新后再操作。',
    );
  }
  final explicit = detail?.composer ?? task.composer;
  if (explicit != null) {
    return explicit;
  }

  // NEVER infer or guess canSend/canStop when the gateway/snapshot omits `composer`
  // capability metadata (older gateway or incomplete payload) — stay honestly read-only!
  final rawState = (detail?.rawState ?? task.rawState).trim().toLowerCase();
  final scope = detail?.scope ?? task.scope;
  final reason = (rawState == 'offline' || rawState == 'stale_unverified')
      ? '${task.agent.label} 当前离线或状态待核实，暂无法发送。'
      : '当前网关未提供桌面发送能力或正在等待状态同步，请刷新或升级网关。';
  return WorkbenchComposerCapability(
    canSend: false,
    sendDisabledReason: reason,
    canStop: false,
    stopDisabledReason: '当前网关未提供可校验的停止能力或正在等待状态同步。',
    runtimeKey: scope,
  );
}

/// Formats elapsed duration as compact `M:SS` or `H:MM:SS` clock (matching upstream `formatClock`).
String formatElapsedClock(Duration duration) {
  final totalSeconds = math.max(0, duration.inSeconds);
  final hours = totalSeconds ~/ 3600;
  final minutes = (totalSeconds % 3600) ~/ 60;
  final seconds = totalSeconds % 60;
  if (hours > 0) {
    return '$hours:${minutes.toString().padLeft(2, '0')}:${seconds.toString().padLeft(2, '0')}';
  }
  return '$minutes:${seconds.toString().padLeft(2, '0')}';
}

/// Formats measured step/turn durations cleanly (`<0.1 秒`, `2.4 秒`, `1 分 23 秒`).
String formatDurationSpan(Duration duration) {
  final ms = duration.inMilliseconds;
  if (ms < 0) return '—';
  if (ms < 100) return '<0.1 秒';
  if (ms < 60000) {
    final sec = ms / 1000.0;
    return '${sec.toStringAsFixed(sec < 10 ? 1 : 0)} 秒';
  }
  final totalSec = ms ~/ 1000;
  final mins = totalSec ~/ 60;
  final remSec = totalSec % 60;
  if (remSec == 0) return '$mins 分';
  return '$mins 分 $remSec 秒';
}

/// Formats a turn start timestamp as `今天 10:02` / `昨天 19:59` / `12-28 16:20`.
String formatTurnWhen(Object? raw, {DateTime? now}) {
  final dt = parseFlexibleDateTime(raw);
  if (dt == null) return '';
  final ref = now ?? DateTime.now();
  final today = DateTime(ref.year, ref.month, ref.day);
  final yesterday = today.subtract(const Duration(days: 1));
  final hh = dt.hour.toString().padLeft(2, '0');
  final mm = dt.minute.toString().padLeft(2, '0');
  if (!dt.isBefore(today)) return '今天 $hh:$mm';
  if (!dt.isBefore(yesterday)) return '昨天 $hh:$mm';
  final mo = dt.month.toString().padLeft(2, '0');
  final dy = dt.day.toString().padLeft(2, '0');
  return '$mo-$dy $hh:$mm';
}

final math.Random _uuidRng = _createSecureRandom();

math.Random _createSecureRandom() {
  try {
    return math.Random.secure();
  } catch (_) {
    return math.Random();
  }
}

/// Generates an RFC 4122 version 4 UUID string for idempotent `opId` actions.
String generateUuidV4() {
  final bytes = List<int>.generate(16, (_) => _uuidRng.nextInt(256));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  String hex(int b) => b.toRadixString(16).padLeft(2, '0');
  final s = [for (final b in bytes) hex(b)].join();
  return '${s.substring(0, 8)}-${s.substring(8, 12)}-${s.substring(12, 16)}-${s.substring(16, 20)}-${s.substring(20, 32)}';
}
