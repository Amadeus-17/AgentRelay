// AgentRelay Desktop Workbench data models (aligned 1:1 with gateway/src/workbench/types.ts
// and Windows C# DesktopBindings.cs / DesktopWorkbenchForm.cs).

import 'package:flutter/foundation.dart';

enum WorkbenchAgent {
  codex,
  antigravity,
  claude;

  String get wire => name;

  String get label => switch (this) {
    WorkbenchAgent.codex => 'Codex',
    WorkbenchAgent.antigravity => 'Antigravity',
    WorkbenchAgent.claude => 'Claude',
  };

  static WorkbenchAgent parse(Object? raw) {
    final s = (raw ?? '').toString().trim().toLowerCase();
    return switch (s) {
      'codex' => WorkbenchAgent.codex,
      'antigravity' || 'agy' => WorkbenchAgent.antigravity,
      'claude' || 'claudedesktop' || 'claudecli' || 'claude-cli' => WorkbenchAgent.claude,
      _ => WorkbenchAgent.codex,
    };
  }
}

enum WorkbenchTaskState {
  queued,
  accepted,
  running,
  backgroundRunning,
  waitingQuestion,
  waitingApproval,
  completed,
  failed,
  interrupted,
  staleUnverified,
  unknown,
  offline;

  String get wire => switch (this) {
    queued => 'queued',
    accepted => 'accepted',
    running => 'running',
    backgroundRunning => 'background_running',
    waitingQuestion => 'waiting_question',
    waitingApproval => 'waiting_approval',
    completed => 'completed',
    failed => 'failed',
    interrupted => 'interrupted',
    staleUnverified => 'stale_unverified',
    unknown => 'unknown',
    offline => 'offline',
  };

  static WorkbenchTaskState parse(Object? raw) {
    return switch ((raw ?? '').toString().trim().toLowerCase()) {
      'queued' => queued,
      'accepted' => accepted,
      'running' => running,
      'background_running' => backgroundRunning,
      'waiting_question' => waitingQuestion,
      'waiting_approval' => waitingApproval,
      'completed' => completed,
      'failed' => failed,
      'interrupted' => interrupted,
      'stale_unverified' => staleUnverified,
      'offline' => offline,
      _ => unknown,
    };
  }
}

enum WorkbenchTaskGroup {
  needsMe,
  running,
  completed,
  idle;

  static WorkbenchTaskGroup parse(Object? raw) {
    return switch ((raw ?? '').toString().trim().toLowerCase()) {
      'needs_me' => needsMe,
      'running' => running,
      'completed' => completed,
      _ => idle,
    };
  }
}

enum TaskListFilter { all, needsMe, running, completed }

@immutable
class WorkbenchOpenHint {
  const WorkbenchOpenHint({
    required this.app,
    required this.label,
    required this.actionNote,
  });

  final String app;
  final String label;
  final String actionNote;

  factory WorkbenchOpenHint.fromJson(Map<String, dynamic>? json, WorkbenchAgent fallbackAgent) {
    final map = json ?? const <String, dynamic>{};
    return WorkbenchOpenHint(
      app: _str(map['app']) ?? fallbackAgent.wire,
      label: _str(map['label']) ?? '打开 ${fallbackAgent.label} 查看/处理',
      actionNote: _str(map['actionNote']) ?? '审批确认与继续对话请回到对应桌面软件中处理。',
    );
  }
}

@immutable
class WorkbenchGatewayConnections {
  const WorkbenchGatewayConnections({
    required this.total,
    required this.mobile,
    required this.web,
    required this.foreground,
    this.providerRpc = false,
  });

  final int total;
  final int mobile;
  final int web;
  final int foreground;
  final bool providerRpc;

  factory WorkbenchGatewayConnections.fromDynamic(Object? raw, Object? detailRaw) {
    if (raw is Map) {
      final m = _asMap(raw);
      final mobile = _int(m['mobile']);
      final web = _int(m['web']);
      final total = _int(m['total'], fallback: mobile + web);
      return WorkbenchGatewayConnections(
        total: total,
        mobile: mobile,
        web: web,
        foreground: _int(m['foreground']),
        providerRpc: _bool(m['providerRpc']),
      );
    }
    if (detailRaw is Map) {
      final m = _asMap(detailRaw);
      final mobile = _int(m['mobile']);
      final web = _int(m['web']);
      final total = raw is num ? raw.toInt() : _int(m['total'], fallback: mobile + web);
      return WorkbenchGatewayConnections(
        total: total,
        mobile: mobile,
        web: web,
        foreground: _int(m['foreground']),
        providerRpc: _bool(m['providerRpc']),
      );
    }
    final count = raw is num ? raw.toInt() : 0;
    return WorkbenchGatewayConnections(total: count, mobile: 0, web: 0, foreground: 0);
  }

  String formatSummary(int deviceFallback) {
    if (mobile > 0 || web > 0) {
      return '$total（手机 $mobile / 网页 $web）';
    }
    if (total > 0) return '$total';
    return '$deviceFallback';
  }
}

@immutable
class WorkbenchGatewayInfo {
  const WorkbenchGatewayInfo({
    this.online = false,
    this.version,
    this.startedAt,
    this.hostname,
    this.port,
    this.phoneLanReady = false,
    this.relayReady = false,
    this.relayConnectedCount = 0,
    this.lastMobileReceiptAt,
    this.lanUrls = const [],
    this.tailscaleUrls = const [],
    this.connections,
    this.passwordConfigured = false,
    this.error,
  });

  final bool online;
  final String? version;
  final String? startedAt;
  final String? hostname;
  final int? port;
  final bool phoneLanReady;
  final bool relayReady;
  final int relayConnectedCount;
  final String? lastMobileReceiptAt;
  final List<String> lanUrls;
  final List<String> tailscaleUrls;
  final WorkbenchGatewayConnections? connections;
  final bool passwordConfigured;
  final String? error;

  factory WorkbenchGatewayInfo.fromJson(Map<String, dynamic>? json) {
    final map = json ?? const <String, dynamic>{};
    return WorkbenchGatewayInfo(
      online: map.containsKey('online') ? _bool(map['online']) : true,
      version: _str(map['version']),
      startedAt: _str(map['startedAt']),
      hostname: _str(map['hostname']),
      port: map['port'] is num ? (map['port'] as num).toInt() : null,
      phoneLanReady: _bool(map['phoneLanReady']),
      relayReady: _bool(map['relayReady']),
      relayConnectedCount: _int(map['relayConnectedCount']),
      lastMobileReceiptAt: _str(map['lastMobileReceiptAt']),
      lanUrls: _strList(map['lanUrls']),
      tailscaleUrls: _strList(map['tailscaleUrls']),
      connections: (map.containsKey('connections') || map.containsKey('connectionsDetail'))
          ? WorkbenchGatewayConnections.fromDynamic(map['connections'], map['connectionsDetail'])
          : null,
      passwordConfigured: _bool(map['passwordConfigured']),
      error: _str(map['error']),
    );
  }
}

@immutable
class WorkbenchProviderSummary {
  const WorkbenchProviderSummary({
    required this.agent,
    required this.label,
    required this.status,
    required this.statusLabel,
    this.runtimeLabel,
    required this.runningCount,
    required this.backgroundCount,
    required this.needsMeCount,
    required this.completedCount,
    required this.failedCount,
    required this.totalLoaded,
    required this.partial,
    this.partialReason,
    this.error,
    this.lastSuccessAt,
  });

  final WorkbenchAgent agent;
  final String label;
  final String status;
  final String statusLabel;
  final String? runtimeLabel;
  final int runningCount;
  final int backgroundCount;
  final int needsMeCount;
  final int completedCount;
  final int failedCount;
  final int totalLoaded;
  final bool partial;
  final String? partialReason;
  final String? error;
  final String? lastSuccessAt;

  factory WorkbenchProviderSummary.fromJson(Map<String, dynamic> map) {
    final agent = WorkbenchAgent.parse(map['agent']);
    return WorkbenchProviderSummary(
      agent: agent,
      label: _str(map['label']) ?? agent.label,
      status: _str(map['status']) ?? 'unknown',
      statusLabel: _str(map['statusLabel']) ?? '未知',
      runtimeLabel: _str(map['runtimeLabel']),
      runningCount: _int(map['runningCount']),
      backgroundCount: _int(map['backgroundCount']),
      needsMeCount: _int(map['needsMeCount']),
      completedCount: _int(map['completedCount']),
      failedCount: _int(map['failedCount']),
      totalLoaded: _int(map['totalLoaded']),
      partial: _bool(map['partial']),
      partialReason: _str(map['partialReason']),
      error: _str(map['error']),
      lastSuccessAt: _str(map['lastSuccessAt']),
    );
  }
}

@immutable
class WorkbenchTaskProgress {
  const WorkbenchTaskProgress({
    required this.active,
    required this.mode,
    this.currentStep,
    this.startedAt,
    this.endedAt,
    this.elapsedMs,
    this.completedSteps,
    this.totalSteps,
    this.isBackground = false,
    this.stale = false,
    this.note,
  });

  final bool active;
  final String mode; // 'determinate' | 'indeterminate' | 'waiting' | 'done' | 'failed' | 'interrupted' | 'idle' | 'offline'
  final String? currentStep;
  final String? startedAt;
  final String? endedAt;
  final int? elapsedMs;
  final int? completedSteps;
  final int? totalSteps;
  final bool isBackground;
  final bool stale;
  final String? note;

  bool get isDeterminate =>
      mode == 'determinate' &&
      completedSteps != null &&
      totalSteps != null &&
      totalSteps! > 0;

  double? get fraction => isDeterminate ? (completedSteps! / totalSteps!).clamp(0.0, 1.0) : null;

  factory WorkbenchTaskProgress.fromJson(Map<String, dynamic> map) {
    return WorkbenchTaskProgress(
      active: _bool(map['active']),
      mode: (_str(map['mode']) ?? 'idle').trim().toLowerCase(),
      currentStep: _str(map['currentStep']),
      startedAt: _str(map['startedAt']),
      endedAt: _str(map['endedAt']),
      elapsedMs: _nullableInt(map['elapsedMs']),
      completedSteps: _nullableInt(map['completedSteps']),
      totalSteps: _nullableInt(map['totalSteps']),
      isBackground: _bool(map['isBackground']),
      stale: _bool(map['stale']),
      note: _str(map['note']),
    );
  }
}

@immutable
class WorkbenchTraceStep {
  const WorkbenchTraceStep({
    required this.id,
    required this.kind,
    this.category,
    required this.title,
    required this.status,
    this.startedAt,
    this.endedAt,
    this.durationMs,
    this.progressFraction,
  });

  final String id;
  final String kind; // 'step' | 'tool' | 'plan' | 'reply' | 'waiting' | 'status' | 'error'
  final String? category; // 'read' | 'edit' | 'command' | 'search' | 'plan' | 'reply' | 'approval' | 'question' | 'other'
  final String title;
  final String status; // 'running' | 'completed' | 'waiting' | 'failed' | 'interrupted' | 'pending'
  final String? startedAt;
  final String? endedAt;
  final int? durationMs;
  final double? progressFraction;

  factory WorkbenchTraceStep.fromJson(Map<String, dynamic> map, int index) {
    final rawFrac = map['progressFraction'];
    final frac = rawFrac is num ? rawFrac.toDouble().clamp(0.0, 1.0) : null;
    return WorkbenchTraceStep(
      id: _str(map['id']) ?? 'step_$index',
      kind: (_str(map['kind']) ?? 'step').trim().toLowerCase(),
      category: _str(map['category'])?.trim().toLowerCase(),
      title: _str(map['title']) ?? '执行步骤',
      status: (_str(map['status']) ?? 'completed').trim().toLowerCase(),
      startedAt: _str(map['startedAt']),
      endedAt: _str(map['endedAt']),
      durationMs: _nullableInt(map['durationMs']),
      progressFraction: frac,
    );
  }
}

@immutable
class WorkbenchComposerCapability {
  const WorkbenchComposerCapability({
    required this.canSend,
    this.sendMode,
    this.sendDisabledReason,
    required this.canStop,
    this.stopMode,
    this.stopDisabledReason,
    this.expectedRevision,
    this.expectedTurnId,
    this.cliTurn,
    this.desktopBinding,
    this.desktopTurn,
    this.runtimeKey,
    this.placeholder,
  });

  final bool canSend;
  final String? sendMode; // 'idle' | 'native' | 'steer' | 'queue'
  final String? sendDisabledReason;
  final bool canStop;
  final String? stopMode; // 'interrupt' | 'stop_next' | 'stop'
  final String? stopDisabledReason;
  final String? expectedRevision;
  final String? expectedTurnId;
  final String? cliTurn;
  final String? desktopBinding;
  final String? desktopTurn;
  final String? runtimeKey;
  final String? placeholder;

  /// Verifiable current-turn binding required before dispatching stop (never id-only stop!).
  bool get hasVerifiableTurnBinding =>
      (expectedTurnId != null && expectedTurnId!.trim().isNotEmpty) ||
      (expectedRevision != null && expectedRevision!.trim().isNotEmpty) ||
      (cliTurn != null && cliTurn!.trim().isNotEmpty) ||
      ((desktopBinding != null && desktopBinding!.trim().isNotEmpty) &&
          (desktopTurn != null && desktopTurn!.trim().isNotEmpty));

  bool get canStopSafely => canStop && hasVerifiableTurnBinding;

  factory WorkbenchComposerCapability.fromJson(Map<String, dynamic> map) {
    return WorkbenchComposerCapability(
      canSend: _bool(map['canSend']),
      sendMode: _str(map['sendMode']),
      sendDisabledReason: _str(map['sendDisabledReason']),
      canStop: _bool(map['canStop']),
      stopMode: _str(map['stopMode']),
      stopDisabledReason: _str(map['stopDisabledReason']),
      expectedRevision: _str(map['expectedRevision']),
      expectedTurnId: _str(map['expectedTurnId']),
      cliTurn: _str(map['cliTurn']),
      desktopBinding: _str(map['desktopBinding']),
      desktopTurn: _str(map['desktopTurn']),
      runtimeKey: _str(map['runtimeKey']),
      placeholder: _str(map['placeholder']),
    );
  }
}

@immutable
class WorkbenchActionReceipt {
  const WorkbenchActionReceipt({
    required this.opId,
    required this.agent,
    required this.id,
    this.scope,
    this.mode,
    required this.status,
    this.turnId,
    this.at,
  });

  final String opId;
  final WorkbenchAgent agent;
  final String id;
  final String? scope;
  final String? mode;
  final String status; // 'accepted' | 'applied' | 'queued' | 'pending' | 'unknown' | 'failed' | 'stopped'
  final String? turnId;
  final String? at;

  factory WorkbenchActionReceipt.fromJson(Map<String, dynamic> map) {
    return WorkbenchActionReceipt(
      opId: _str(map['opId']) ?? '',
      agent: WorkbenchAgent.parse(map['agent']),
      id: _str(map['id']) ?? '',
      scope: _str(map['scope']),
      mode: _str(map['mode']),
      status: (_str(map['status']) ?? 'unknown').trim().toLowerCase(),
      turnId: _str(map['turnId']),
      at: _str(map['at']),
    );
  }
}

@immutable
class WorkbenchCommandResponse {
  const WorkbenchCommandResponse({
    required this.ok,
    this.receipt,
    this.code,
    this.error,
    this.uncertain = false,
  });

  final bool ok;
  final WorkbenchActionReceipt? receipt;
  final String? code;
  final String? error;
  final bool uncertain;

  String get receiptStatus => (receipt?.status ?? '').trim().toLowerCase();

  bool get isConfirmedAccepted =>
      ok &&
      !uncertain &&
      (receiptStatus == 'accepted' ||
          receiptStatus == 'applied' ||
          receiptStatus == 'queued' ||
          receiptStatus == 'stopped');

  bool get isPendingConfirmation => ok && !uncertain && receiptStatus == 'pending';

  bool get isUnknownOutcome => uncertain || receiptStatus == 'unknown';

  factory WorkbenchCommandResponse.fromJson(Map<String, dynamic> map, {bool uncertainFallback = false}) {
    final receiptMap = _asNullableMap(map['receipt']);
    final receipt = receiptMap != null ? WorkbenchActionReceipt.fromJson(receiptMap) : null;
    final receiptStatus = (receipt?.status ?? '').trim().toLowerCase();
    final isUncertain = _bool(map['uncertain']) || uncertainFallback || receiptStatus == 'unknown';
    final rawOk = map['ok'] == true;
    final effectiveOk = rawOk && !isUncertain && receiptStatus != 'failed';
    return WorkbenchCommandResponse(
      ok: effectiveOk,
      receipt: receipt,
      code: _str(map['code']),
      error: _str(map['error']),
      uncertain: isUncertain,
    );
  }
}

@immutable
class WorkbenchTaskItem {
  const WorkbenchTaskItem({
    required this.identityKey,
    required this.agent,
    required this.id,
    this.scope,
    this.runtimeLabel,
    this.runId,
    this.turnId,
    required this.title,
    required this.project,
    this.workspace,
    required this.state,
    required this.rawState,
    required this.stateLabel,
    required this.group,
    this.waitReason,
    this.pendingApprovals = 0,
    this.pendingQuestions = 0,
    required this.summary,
    this.latestStep,
    this.updatedAt,
    this.lastActivityAt,
    this.backgroundRunning = false,
    this.backgroundState,
    required this.hasExplicitCompletion,
    required this.openHint,
    this.progress,
    this.composer,
  });

  final String identityKey;
  final WorkbenchAgent agent;
  final String id;
  final String? scope;
  final String? runtimeLabel;
  final String? runId;
  final String? turnId;
  final String title;
  final String project;
  final String? workspace;
  final WorkbenchTaskState state;
  final String rawState;
  final String stateLabel;
  final WorkbenchTaskGroup group;
  final String? waitReason;
  final int pendingApprovals;
  final int pendingQuestions;
  final String summary;
  final String? latestStep;
  final String? updatedAt;
  final String? lastActivityAt;
  final bool backgroundRunning;
  final String? backgroundState;
  final bool hasExplicitCompletion;
  final WorkbenchOpenHint openHint;
  final WorkbenchTaskProgress? progress;
  final WorkbenchComposerCapability? composer;

  factory WorkbenchTaskItem.fromJson(Map<String, dynamic> map) {
    final agent = WorkbenchAgent.parse(map['agent']);
    final id = _str(map['id']) ?? '';
    final scope = _str(map['scope']);
    final rawState = (_str(map['state']) ?? 'unknown').trim().toLowerCase();
    final progressMap = _asNullableMap(map['progress']);
    final composerMap = _asNullableMap(map['composer']);
    return WorkbenchTaskItem(
      identityKey: _str(map['identityKey']) ?? '${agent.wire}|${scope ?? ''}|$id',
      agent: agent,
      id: id,
      scope: scope,
      runtimeLabel: _str(map['runtimeLabel']),
      runId: _str(map['runId']),
      turnId: _str(map['turnId']),
      title: _str(map['title']) ?? '未命名对话',
      project: _str(map['project']) ?? '未指定项目',
      workspace: _str(map['workspace']),
      state: WorkbenchTaskState.parse(rawState),
      rawState: rawState,
      stateLabel: _str(map['stateLabel']) ?? '',
      group: WorkbenchTaskGroup.parse(map['group']),
      waitReason: _str(map['waitReason']),
      pendingApprovals: _int(map['pendingApprovals']),
      pendingQuestions: _int(map['pendingQuestions']),
      summary: _str(map['summary']) ?? '',
      latestStep: _str(map['latestStep']),
      updatedAt: _str(map['updatedAt']),
      lastActivityAt: _str(map['lastActivityAt']),
      backgroundRunning: _bool(map['backgroundRunning']),
      backgroundState: _str(map['backgroundState']),
      hasExplicitCompletion: _bool(map['hasExplicitCompletion']),
      openHint: WorkbenchOpenHint.fromJson(_asNullableMap(map['openHint']), agent),
      progress: progressMap != null ? WorkbenchTaskProgress.fromJson(progressMap) : null,
      composer: composerMap != null ? WorkbenchComposerCapability.fromJson(composerMap) : null,
    );
  }
}

@immutable
class WorkbenchDeviceSummary {
  const WorkbenchDeviceSummary({
    required this.id,
    required this.name,
    this.deviceKey,
    this.path,
    this.relayRegion,
    this.access,
    this.platform,
    this.connected = false,
    this.connectionKnown = true,
    this.createdAt,
    this.lastSeenAt,
    this.expiresAt,
    this.transport,
  });

  final String id;
  final String name;
  final String? platform;
  final bool connected;
  final bool connectionKnown;
  final String? deviceKey;
  final String? path;
  final String? relayRegion;
  final String? access;
  String get routeLabel {
    final via = transport ?? '';
    if (via == '自建中继') {
      return relayRegion == null || relayRegion!.isEmpty
          ? '自建中继'
          : '自建中继 · $relayRegion';
    }
    if (via != 'Tailscale') return via;
    return switch(path) {
      'direct' => 'Tailscale · 直连',
      'peer-relay' => 'Tailscale · 对等中继',
      'relay' => 'Tailscale · 中继${relayRegion == null ? '' : ' ($relayRegion)'}',
      _ => 'Tailscale · 路径待确认',
    };
  }
  final Object? createdAt;
  final Object? lastSeenAt;
  final Object? expiresAt;
  final String? transport;

  factory WorkbenchDeviceSummary.fromJson(Map<String, dynamic> map) {
    return WorkbenchDeviceSummary(
      id: _str(map['id']) ?? '',
      name: _str(map['name']) ?? '移动设备',
      platform: _str(map['platform']),
      connected: _bool(map['connected']),
      connectionKnown: map['connected'] is bool,
      deviceKey: _str(map['deviceKey']),
      path: _str(map['path']),
      relayRegion: _str(map['relayRegion']),
      access: _str(map['access']),
      createdAt: map['createdAt'],
      lastSeenAt: map['lastSeenAt'],
      expiresAt: map['expiresAt'],
      transport: _str(map['transport']),
    );
  }
}

@immutable
class WorkbenchOptionalCapabilities {
  const WorkbenchOptionalCapabilities({
    this.dshDiscovered = false,
    this.dshAvailable = false,
    this.dshLabel,
    this.usageAvailable = false,
    this.butlerAvailable = false,
  });

  final bool dshDiscovered;
  final bool dshAvailable;
  final String? dshLabel;
  final bool usageAvailable;
  final bool butlerAvailable;

  factory WorkbenchOptionalCapabilities.fromJson(Map<String, dynamic>? map) {
    if (map == null) return const WorkbenchOptionalCapabilities();
    return WorkbenchOptionalCapabilities(
      dshDiscovered: _bool(map['dshDiscovered']),
      dshAvailable: _bool(map['dshAvailable']),
      dshLabel: _str(map['dshLabel']),
      usageAvailable: _bool(map['usageAvailable']),
      butlerAvailable: _bool(map['butlerAvailable']),
    );
  }
}

@immutable
class WorkbenchSnapshot {
  const WorkbenchSnapshot({
    required this.ok,
    required this.generatedAt,
    required this.gateway,
    required this.providers,
    required this.tasks,
    required this.partial,
    required this.warnings,
    required this.devices,
    this.optionalCapabilities,
    this.error,
  });

  final bool ok;
  final String generatedAt;
  final WorkbenchGatewayInfo gateway;
  final List<WorkbenchProviderSummary> providers;
  final List<WorkbenchTaskItem> tasks;
  final bool partial;
  final List<String> warnings;
  final List<WorkbenchDeviceSummary> devices;
  final WorkbenchOptionalCapabilities? optionalCapabilities;
  final String? error;

  factory WorkbenchSnapshot.fromJson(Map<String, dynamic> map) {
    return WorkbenchSnapshot(
      ok: map['ok'] != false,
      generatedAt: _str(map['generatedAt']) ?? '',
      gateway: WorkbenchGatewayInfo.fromJson(_asNullableMap(map['gateway'])),
      providers: _mapList(map['providers']).map(WorkbenchProviderSummary.fromJson).toList(),
      tasks: _mapList(map['tasks']).map(WorkbenchTaskItem.fromJson).toList(),
      partial: _bool(map['partial']),
      warnings: _strList(map['warnings']),
      devices: _mapList(map['devices']).map(WorkbenchDeviceSummary.fromJson).toList(),
      optionalCapabilities: map['optionalCapabilities'] is Map
          ? WorkbenchOptionalCapabilities.fromJson(_asMap(map['optionalCapabilities']))
          : null,
      error: _str(map['error']),
    );
  }
}

@immutable
class WorkbenchTaskMessage {
  const WorkbenchTaskMessage({
    required this.id,
    required this.role,
    required this.text,
    this.timestamp,
    this.stepLabel,
    this.imageCount = 0,
  });

  final String id;
  final String role;
  final String text;
  final String? timestamp;
  final String? stepLabel;
  final int imageCount;

  factory WorkbenchTaskMessage.fromJson(Map<String, dynamic> map, int index) {
    return WorkbenchTaskMessage(
      id: _str(map['id']) ?? 'msg_$index',
      role: _str(map['role']) ?? 'assistant',
      text: _str(map['text']) ?? '',
      timestamp: _str(map['timestamp']),
      stepLabel: _str(map['stepLabel']),
      imageCount: _nullableInt(map['imageCount']) ?? 0,
    );
  }
}

@immutable
class WorkbenchTaskDetail {
  const WorkbenchTaskDetail({
    required this.ok,
    required this.identityKey,
    required this.agent,
    required this.id,
    this.scope,
    this.runtimeLabel,
    required this.title,
    required this.project,
    this.workspace,
    required this.state,
    required this.rawState,
    required this.stateLabel,
    required this.group,
    this.waitReason,
    this.pendingApprovals = 0,
    this.pendingQuestions = 0,
    this.updatedAt,
    required this.fetchedAt,
    this.partial = false,
    this.partialReason,
    required this.openHint,
    required this.messages,
    this.progress,
    this.trace = const [],
    this.composer,
    this.error,
  });

  final bool ok;
  final String identityKey;
  final WorkbenchAgent agent;
  final String id;
  final String? scope;
  final String? runtimeLabel;
  final String title;
  final String project;
  final String? workspace;
  final WorkbenchTaskState state;
  final String rawState;
  final String stateLabel;
  final WorkbenchTaskGroup group;
  final String? waitReason;
  final int pendingApprovals;
  final int pendingQuestions;
  final String? updatedAt;
  final String fetchedAt;
  final bool partial;
  final String? partialReason;
  final WorkbenchOpenHint openHint;
  final List<WorkbenchTaskMessage> messages;
  final WorkbenchTaskProgress? progress;
  final List<WorkbenchTraceStep> trace;
  final WorkbenchComposerCapability? composer;
  final String? error;

  factory WorkbenchTaskDetail.fromJson(Map<String, dynamic> map) {
    final agent = WorkbenchAgent.parse(map['agent']);
    final id = _str(map['id']) ?? '';
    final scope = _str(map['scope']);
    final rawState = (_str(map['state']) ?? 'unknown').trim().toLowerCase();
    final msgList = _mapList(map['messages']);
    final traceList = _mapList(map['trace']);
    final progressMap = _asNullableMap(map['progress']);
    final composerMap = _asNullableMap(map['composer']);
    return WorkbenchTaskDetail(
      ok: map['ok'] != false,
      identityKey: _str(map['identityKey']) ?? '${agent.wire}|${scope ?? ''}|$id',
      agent: agent,
      id: id,
      scope: scope,
      runtimeLabel: _str(map['runtimeLabel']),
      title: _str(map['title']) ?? '未命名对话',
      project: _str(map['project']) ?? '未指定项目',
      workspace: _str(map['workspace']),
      state: WorkbenchTaskState.parse(rawState),
      rawState: rawState,
      stateLabel: _str(map['stateLabel']) ?? '',
      group: WorkbenchTaskGroup.parse(map['group']),
      waitReason: _str(map['waitReason']),
      pendingApprovals: _int(map['pendingApprovals']),
      pendingQuestions: _int(map['pendingQuestions']),
      updatedAt: _str(map['updatedAt']),
      fetchedAt: _str(map['fetchedAt']) ?? '',
      partial: _bool(map['partial']),
      partialReason: _str(map['partialReason']),
      openHint: WorkbenchOpenHint.fromJson(_asNullableMap(map['openHint']), agent),
      messages: [
        for (var i = 0; i < msgList.length; i++) WorkbenchTaskMessage.fromJson(msgList[i], i),
      ],
      progress: progressMap != null ? WorkbenchTaskProgress.fromJson(progressMap) : null,
      trace: [
        for (var i = 0; i < traceList.length; i++) WorkbenchTraceStep.fromJson(traceList[i], i),
      ],
      composer: composerMap != null ? WorkbenchComposerCapability.fromJson(composerMap) : null,
      error: _str(map['error']),
    );
  }
}

@immutable
class WorkbenchLogs {
  const WorkbenchLogs({
    required this.ok,
    required this.lines,
    this.error,
  });

  final bool ok;
  final List<String> lines;
  final String? error;

  factory WorkbenchLogs.fromJson(Map<String, dynamic> map) {
    return WorkbenchLogs(
      ok: map['ok'] != false,
      lines: _strList(map['lines']),
      error: _str(map['error']),
    );
  }
}

@immutable
class AppCandidate {
  const AppCandidate({
    required this.id,
    required this.app,
    required this.kind,
    required this.productName,
    this.version,
    required this.source,
    required this.path,
    this.packageFamilyName,
    this.aumid,
    required this.verified,
    this.verificationLabel,
    this.verificationError,
    this.running = false,
  });

  final String id;
  final String app;
  final String kind;
  final String productName;
  final String? version;
  final String source;
  final String path;
  final String? packageFamilyName;
  final String? aumid;
  final bool verified;
  final String? verificationLabel;
  final String? verificationError;
  final bool running;

  factory AppCandidate.fromJson(Map<String, dynamic> map, int index) {
    return AppCandidate(
      id: _str(map['id']) ?? 'cand_$index',
      app: _str(map['app']) ?? '',
      kind: _str(map['kind']) ?? 'exe',
      productName: _str(map['productName']) ?? _str(map['label']) ?? '本地应用',
      version: _str(map['version']),
      source: _str(map['source']) ?? '本机发现',
      path: _str(map['path']) ?? '',
      packageFamilyName: _str(map['packageFamilyName']),
      aumid: _str(map['aumid']),
      verified: _bool(map['verified']),
      verificationLabel: _str(map['verificationLabel']),
      verificationError: _str(map['verificationError']),
      running: _bool(map['running']),
    );
  }

  Map<String, dynamic> toJson() => {
    'id': id,
    'app': app,
    'kind': kind,
    'productName': productName,
    if (version != null) 'version': version,
    'source': source,
    'path': path,
    if (packageFamilyName != null) 'packageFamilyName': packageFamilyName,
    if (aumid != null) 'aumid': aumid,
    'verified': verified,
    if (verificationLabel != null) 'verificationLabel': verificationLabel,
    if (verificationError != null) 'verificationError': verificationError,
    'running': running,
  };
}

@immutable
class AppBindingRecord {
  const AppBindingRecord({
    required this.app,
    required this.label,
    required this.mode,
    required this.bindingStatus,
    this.bindingInvalidReason,
    this.selectedKind,
    this.selectedPath,
    this.selectedPackageFamilyName,
    this.selectedAumid,
    this.displayVersion,
    this.verifiedAt,
    this.bridgeNote,
    this.multiInstanceNote,
    required this.discovered,
    required this.pathVerified,
    required this.bindingSaved,
    required this.processRunning,
    required this.bridgeConnected,
    required this.sessionsReadable,
    required this.candidates,
  });

  final String app;
  final String label;
  final String mode; // 'auto' | 'manual'
  final String bindingStatus; // 'valid' | 'invalid' | 'auto' | 'not_found'
  final String? bindingInvalidReason;
  final String? selectedKind;
  final String? selectedPath;
  final String? selectedPackageFamilyName;
  final String? selectedAumid;
  final String? displayVersion;
  final String? verifiedAt;
  final String? bridgeNote;
  final String? multiInstanceNote;
  final bool discovered;
  final bool pathVerified;
  final bool bindingSaved;
  final bool processRunning;
  final bool bridgeConnected;
  final bool sessionsReadable;
  final List<AppCandidate> candidates;

  String get effectivePath => selectedPath ?? (candidates.isNotEmpty ? candidates.first.path : '');

  AppBindingRecord copyWith({
    bool? bridgeConnected,
    bool? sessionsReadable,
    String? bridgeNote,
    bool clearBridgeNote = false,
  }) => AppBindingRecord(
    app: app,
    label: label,
    mode: mode,
    bindingStatus: bindingStatus,
    bindingInvalidReason: bindingInvalidReason,
    selectedKind: selectedKind,
    selectedPath: selectedPath,
    selectedPackageFamilyName: selectedPackageFamilyName,
    selectedAumid: selectedAumid,
    displayVersion: displayVersion,
    verifiedAt: verifiedAt,
    bridgeNote: clearBridgeNote ? null : (bridgeNote ?? this.bridgeNote),
    multiInstanceNote: multiInstanceNote,
    discovered: discovered,
    pathVerified: pathVerified,
    bindingSaved: bindingSaved,
    processRunning: processRunning,
    bridgeConnected: bridgeConnected ?? this.bridgeConnected,
    sessionsReadable: sessionsReadable ?? this.sessionsReadable,
    candidates: candidates,
  );

  factory AppBindingRecord.empty(String app, String label) => AppBindingRecord(
    app: app,
    label: label,
    mode: 'auto',
    bindingStatus: 'not_found',
    discovered: false,
    pathVerified: false,
    bindingSaved: false,
    processRunning: false,
    bridgeConnected: false,
    sessionsReadable: false,
    candidates: const [],
  );

  factory AppBindingRecord.fromJson(Map<String, dynamic> map, {required String fallbackApp, required String fallbackLabel}) {
    final path = _firstNonEmpty([
      _str(map['selectedPath']),
      _str(map['boundPath']),
      _str(map['resolvedPath']),
    ]);
    final family = _firstNonEmpty([
      _str(map['selectedPackageFamilyName']),
      _str(map['packageFamilyName']),
    ]);
    final aumid = _firstNonEmpty([
      _str(map['selectedAumid']),
      _str(map['aumid']),
    ]);
    final kind = _str(map['selectedKind']) ?? (family != null ? 'appx' : null);
    final rawCands = _mapList(map['candidates']);
    return AppBindingRecord(
      app: _str(map['app']) ?? fallbackApp,
      label: _str(map['label']) ?? fallbackLabel,
      mode: _str(map['mode']) ?? 'auto',
      bindingStatus: _str(map['bindingStatus']) ?? 'not_found',
      bindingInvalidReason: _str(map['bindingInvalidReason']),
      selectedKind: kind,
      selectedPath: path,
      selectedPackageFamilyName: family,
      selectedAumid: aumid,
      displayVersion: _str(map['displayVersion']),
      verifiedAt: _str(map['verifiedAt']),
      bridgeNote: _str(map['bridgeNote']),
      multiInstanceNote: _str(map['multiInstanceNote']),
      discovered: _bool(map['discovered']),
      pathVerified: _bool(map['pathVerified']),
      bindingSaved: _bool(map['bindingSaved']),
      processRunning: _bool(map['processRunning']),
      bridgeConnected: _bool(map['bridgeConnected']),
      sessionsReadable: _bool(map['sessionsReadable']),
      candidates: [
        for (var i = 0; i < rawCands.length; i++) AppCandidate.fromJson(rawCands[i], i),
      ],
    );
  }

  Map<String, dynamic> toJson() => {
    'app': app,
    'label': label,
    'mode': mode,
    'bindingStatus': bindingStatus,
    if (bindingInvalidReason != null) 'bindingInvalidReason': bindingInvalidReason,
    if (selectedKind != null) 'selectedKind': selectedKind,
    if (selectedPath != null) 'selectedPath': selectedPath,
    if (selectedPackageFamilyName != null) 'selectedPackageFamilyName': selectedPackageFamilyName,
    if (selectedAumid != null) 'selectedAumid': selectedAumid,
    if (displayVersion != null) 'displayVersion': displayVersion,
    if (verifiedAt != null) 'verifiedAt': verifiedAt,
    if (bridgeNote != null) 'bridgeNote': bridgeNote,
    if (multiInstanceNote != null) 'multiInstanceNote': multiInstanceNote,
    'discovered': discovered,
    'pathVerified': pathVerified,
    'bindingSaved': bindingSaved,
    'processRunning': processRunning,
    'bridgeConnected': bridgeConnected,
    'sessionsReadable': sessionsReadable,
    'candidates': [for (final c in candidates) c.toJson()],
  };
}

@immutable
class ClaudeAuthorizedProject {
  const ClaudeAuthorizedProject({this.id, this.name, required this.cwd});

  final String? id;
  final String? name;
  final String cwd;

  String get displayLabel {
    if (name != null && name!.isNotEmpty && cwd.isNotEmpty && name != cwd) {
      return '$name ($cwd)';
    }
    return cwd.isNotEmpty ? cwd : (name ?? '已授权项目');
  }

  static List<ClaudeAuthorizedProject> parseList(Object? raw) {
    if (raw is! List) return const [];
    final out = <ClaudeAuthorizedProject>[];
    for (final item in raw) {
      if (item is String && item.trim().isNotEmpty) {
        out.add(ClaudeAuthorizedProject(cwd: item.trim()));
      } else if (item is Map) {
        final m = _asMap(item);
        final cwd = _str(m['cwd']) ?? '';
        final name = _str(m['name']);
        if (cwd.isNotEmpty || (name != null && name.isNotEmpty)) {
          out.add(ClaudeAuthorizedProject(id: _str(m['id']), name: name, cwd: cwd));
        }
      }
    }
    return out;
  }

  Map<String, dynamic> toJson() => {
    if (id != null) 'id': id,
    if (name != null) 'name': name,
    'cwd': cwd,
  };
}

@immutable
class ClaudeEnvSummary {
  const ClaudeEnvSummary({
    required this.runtime,
    required this.enabled,
    this.configWarning,
    this.nativeExecutable,
    this.nativeResolvedExecutable,
    required this.nativeProjects,
    this.wslDistribution,
    this.wslUser,
    this.wslExecutable,
    this.wslNodeExecutable,
    required this.wslProjects,
    required this.wslDistrosAvailable,
    this.desktopBindingMode,
    this.desktopBindingStatus,
    this.desktopBindingInvalidReason,
    this.desktopSelectedPath,
    required this.desktopCandidates,
    required this.cliCandidates,
    this.desktopBinding,
  });

  final String runtime; // 'native' | 'wsl'
  final bool enabled;
  final String? configWarning;
  final String? nativeExecutable;
  final String? nativeResolvedExecutable;
  final List<ClaudeAuthorizedProject> nativeProjects;
  final String? wslDistribution;
  final String? wslUser;
  final String? wslExecutable;
  final String? wslNodeExecutable;
  final List<ClaudeAuthorizedProject> wslProjects;
  final List<String> wslDistrosAvailable;
  final String? desktopBindingMode;
  final String? desktopBindingStatus;
  final String? desktopBindingInvalidReason;
  final String? desktopSelectedPath;
  final List<AppCandidate> desktopCandidates;
  final List<AppCandidate> cliCandidates;
  final AppBindingRecord? desktopBinding;

  factory ClaudeEnvSummary.fromJson(Map<String, dynamic> map) {
    final deskCands = _mapList(map['desktopCandidates']);
    final cliCands = _mapList(map['cliCandidates']);
    return ClaudeEnvSummary(
      runtime: _str(map['runtime']) ?? 'native',
      enabled: _bool(map['enabled']),
      configWarning: _str(map['configWarning']),
      nativeExecutable: _str(map['nativeExecutable']),
      nativeResolvedExecutable: _str(map['nativeResolvedExecutable']),
      nativeProjects: ClaudeAuthorizedProject.parseList(map['nativeProjects']),
      wslDistribution: _str(map['wslDistribution']),
      wslUser: _str(map['wslUser']),
      wslExecutable: _str(map['wslExecutable']),
      wslNodeExecutable: _str(map['wslNodeExecutable']),
      wslProjects: ClaudeAuthorizedProject.parseList(map['wslProjects']),
      wslDistrosAvailable: _strList(map['wslDistrosAvailable']),
      desktopBindingMode: _str(map['desktopBindingMode']),
      desktopBindingStatus: _str(map['desktopBindingStatus']),
      desktopBindingInvalidReason: _str(map['desktopBindingInvalidReason']),
      desktopSelectedPath: _str(map['desktopSelectedPath']),
      desktopCandidates: [
        for (var i = 0; i < deskCands.length; i++) AppCandidate.fromJson(deskCands[i], i),
      ],
      cliCandidates: [
        for (var i = 0; i < cliCands.length; i++) AppCandidate.fromJson(cliCands[i], i),
      ],
      desktopBinding: map['desktopBinding'] is Map
          ? AppBindingRecord.fromJson(
              _asMap(map['desktopBinding']),
              fallbackApp: 'claudeDesktop',
              fallbackLabel: 'Claude Desktop',
            )
          : null,
    );
  }

  Map<String, dynamic> toJson() => {
    'runtime': runtime,
    'enabled': enabled,
    if (configWarning != null) 'configWarning': configWarning,
    if (nativeExecutable != null) 'nativeExecutable': nativeExecutable,
    if (nativeResolvedExecutable != null) 'nativeResolvedExecutable': nativeResolvedExecutable,
    'nativeProjects': [for (final p in nativeProjects) p.toJson()],
    if (wslDistribution != null) 'wslDistribution': wslDistribution,
    if (wslUser != null) 'wslUser': wslUser,
    if (wslExecutable != null) 'wslExecutable': wslExecutable,
    if (wslNodeExecutable != null) 'wslNodeExecutable': wslNodeExecutable,
    'wslProjects': [for (final p in wslProjects) p.toJson()],
    'wslDistrosAvailable': wslDistrosAvailable,
    if (desktopBindingMode != null) 'desktopBindingMode': desktopBindingMode,
    if (desktopBindingStatus != null) 'desktopBindingStatus': desktopBindingStatus,
    if (desktopBindingInvalidReason != null) 'desktopBindingInvalidReason': desktopBindingInvalidReason,
    if (desktopSelectedPath != null) 'desktopSelectedPath': desktopSelectedPath,
    'desktopCandidates': [for (final c in desktopCandidates) c.toJson()],
    'cliCandidates': [for (final c in cliCandidates) c.toJson()],
    if (desktopBinding != null) 'desktopBinding': desktopBinding!.toJson(),
  };
}

@immutable
class AppsDiscoveryPayload {
  const AppsDiscoveryPayload({
    required this.ok,
    this.scannedAt,
    this.configWarning,
    required this.codex,
    required this.antigravity,
    required this.claude,
    this.claudeDesktop,
    this.claudeEnv,
    this.error,
  });

  final bool ok;
  final String? scannedAt;
  final String? configWarning;
  final AppBindingRecord codex;
  final AppBindingRecord antigravity;
  final AppBindingRecord claude;
  final AppBindingRecord? claudeDesktop;
  final ClaudeEnvSummary? claudeEnv;
  final String? error;

  AppsDiscoveryPayload copyWith({
    AppBindingRecord? codex,
    AppBindingRecord? antigravity,
    AppBindingRecord? claude,
    AppBindingRecord? claudeDesktop,
  }) => AppsDiscoveryPayload(
    ok: ok,
    scannedAt: scannedAt,
    configWarning: configWarning,
    codex: codex ?? this.codex,
    antigravity: antigravity ?? this.antigravity,
    claude: claude ?? this.claude,
    claudeDesktop: claudeDesktop ?? this.claudeDesktop,
    claudeEnv: claudeEnv,
    error: error,
  );

  AppBindingRecord get effectiveClaudeDesktop {
    if (claudeDesktop != null) return claudeDesktop!;
    if (claudeEnv?.desktopBinding != null) return claudeEnv!.desktopBinding!;
    return AppBindingRecord(
      app: 'claudeDesktop',
      label: 'Claude Desktop',
      mode: claudeEnv?.desktopBindingMode ?? claude.mode,
      bindingStatus: claudeEnv?.desktopBindingStatus ?? claude.bindingStatus,
      bindingInvalidReason: claudeEnv?.desktopBindingInvalidReason ?? claude.bindingInvalidReason,
      selectedPath: claudeEnv?.desktopSelectedPath ?? claude.selectedPath,
      selectedPackageFamilyName: claude.selectedPackageFamilyName,
      selectedAumid: claude.selectedAumid,
      discovered: claude.discovered,
      pathVerified: claude.pathVerified,
      bindingSaved: (claudeEnv?.desktopBindingMode ?? claude.mode) == 'manual',
      processRunning: claude.processRunning,
      bridgeConnected: claude.bridgeConnected,
      sessionsReadable: claude.sessionsReadable,
      candidates: claudeEnv?.desktopCandidates ?? claude.candidates,
    );
  }

  factory AppsDiscoveryPayload.fromJson(Map<String, dynamic> map) {
    final appsRaw = map['apps'];
    Map<String, dynamic>? findApp(String key) {
      if (appsRaw is Map) {
        final v = appsRaw[key];
        if (v is Map) return _asMap(v);
      } else if (appsRaw is List) {
        for (final item in appsRaw) {
          if (item is Map && (_str(item['app']) ?? '').toLowerCase() == key) {
            return _asMap(item);
          }
        }
      }
      return null;
    }

    final codexMap = findApp('codex');
    final agyMap = findApp('antigravity');
    final claudeMap = findApp('claude');
    final envMap = _asNullableMap(map['claudeEnv']);
    final deskMap = _asNullableMap(map['claudeDesktop']);

    return AppsDiscoveryPayload(
      ok: map['ok'] != false,
      scannedAt: _str(map['scannedAt']),
      configWarning: _str(map['configWarning']),
      codex: codexMap != null
          ? AppBindingRecord.fromJson(codexMap, fallbackApp: 'codex', fallbackLabel: 'Codex Desktop')
          : AppBindingRecord.empty('codex', 'Codex Desktop'),
      antigravity: agyMap != null
          ? AppBindingRecord.fromJson(agyMap, fallbackApp: 'antigravity', fallbackLabel: 'Antigravity')
          : AppBindingRecord.empty('antigravity', 'Antigravity'),
      claude: claudeMap != null
          ? AppBindingRecord.fromJson(claudeMap, fallbackApp: 'claude', fallbackLabel: 'Claude')
          : AppBindingRecord.empty('claude', 'Claude'),
      claudeDesktop: deskMap != null
          ? AppBindingRecord.fromJson(deskMap, fallbackApp: 'claudeDesktop', fallbackLabel: 'Claude Desktop')
          : null,
      claudeEnv: envMap != null ? ClaudeEnvSummary.fromJson(envMap) : null,
      error: _str(map['error']),
    );
  }

  Map<String, dynamic> toJson() => {
    'ok': ok,
    if (scannedAt != null) 'scannedAt': scannedAt,
    if (configWarning != null) 'configWarning': configWarning,
    'apps': {
      'codex': codex.toJson(),
      'antigravity': antigravity.toJson(),
      'claude': claude.toJson(),
    },
    if (claudeDesktop != null) 'claudeDesktop': claudeDesktop!.toJson(),
    if (claudeEnv != null) 'claudeEnv': claudeEnv!.toJson(),
    if (error != null) 'error': error,
  };
}

@immutable
class AppVerifyResponse {
  const AppVerifyResponse({
    required this.ok,
    required this.verified,
    this.path,
    this.resolvedPath,
    this.kind,
    this.productName,
    this.version,
    this.publisher,
    this.packageFamilyName,
    this.aumid,
    this.verificationLabel,
    this.verificationError,
    this.error,
    this.code,
  });

  final bool ok;
  final bool verified;
  final String? path;
  final String? resolvedPath;
  final String? kind;
  final String? productName;
  final String? version;
  final String? publisher;
  final String? packageFamilyName;
  final String? aumid;
  final String? verificationLabel;
  final String? verificationError;
  final String? error;
  final String? code;

  factory AppVerifyResponse.fromJson(Map<String, dynamic> map) {
    return AppVerifyResponse(
      ok: map['ok'] == true,
      verified: map['verified'] == true,
      path: _str(map['path']),
      resolvedPath: _str(map['resolvedPath']),
      kind: _str(map['kind']),
      productName: _str(map['productName']),
      version: _str(map['version']),
      publisher: _str(map['publisher']),
      packageFamilyName: _str(map['packageFamilyName']),
      aumid: _str(map['aumid']),
      verificationLabel: _str(map['verificationLabel']),
      verificationError: _str(map['verificationError']),
      error: _str(map['error']),
      code: _str(map['code']),
    );
  }
}

@immutable
class AppBrowseResponse {
  const AppBrowseResponse({
    required this.ok,
    this.cancelled = false,
    this.path,
    this.error,
  });

  final bool ok;
  final bool cancelled;
  final String? path;
  final String? error;

  factory AppBrowseResponse.fromJson(Map<String, dynamic> map) => AppBrowseResponse(
    ok: map['ok'] == true,
    cancelled: map['cancelled'] == true,
    path: _str(map['path']),
    error: _str(map['error']),
  );
}

@immutable
class AppSaveBindingResponse {
  const AppSaveBindingResponse({
    required this.ok,
    this.saved = false,
    this.needsConfirmation = false,
    this.warning,
    this.error,
    this.code,
    this.discovery,
  });

  final bool ok;
  final bool saved;
  final bool needsConfirmation;
  final String? warning;
  final String? error;
  final String? code;
  final AppsDiscoveryPayload? discovery;

  factory AppSaveBindingResponse.fromJson(Map<String, dynamic> map) {
    final discMap = _asNullableMap(map['discovery']);
    return AppSaveBindingResponse(
      ok: map['ok'] == true,
      saved: map['saved'] == true,
      needsConfirmation: map['needsConfirmation'] == true,
      warning: _str(map['warning']),
      error: _str(map['error']),
      code: _str(map['code']),
      discovery: discMap != null ? AppsDiscoveryPayload.fromJson(discMap) : null,
    );
  }
}

@immutable
class AppActionResponse {
  const AppActionResponse({
    required this.ok,
    this.message,
    this.error,
    this.code,
    this.discovery,
  });

  final bool ok;
  final String? message;
  final String? error;
  final String? code;
  final AppsDiscoveryPayload? discovery;

  factory AppActionResponse.fromJson(Map<String, dynamic> map) {
    final discMap = _asNullableMap(map['discovery']);
    return AppActionResponse(
      ok: map['ok'] == true,
      message: _str(map['message']),
      error: _str(map['error']),
      code: _str(map['code']),
      discovery: discMap != null ? AppsDiscoveryPayload.fromJson(discMap) : null,
    );
  }
}

@immutable
class HostInfoPayload {
  const HostInfoPayload({
    required this.mode,
    this.gatewayOwned,
    this.defaultDevices=false,
    this.relayCheckOnly=false,
    this.supportsRelayCheck=false,
    this.openDevices=false,
    this.hostVersion,
    this.gatewayPort,
    this.gatewayRunning = false,
    this.gatewayOnline = false,
    this.gatewayError,
    this.managerUrl,
    this.phonePreviewUrl,
    this.supportsNativeDialogs = false,
    this.supportsAppLaunch = false,
    this.platform,
    this.previewMode = false,
    this.uiEngine = 'flutter-dsh',
  });

  final String mode;
  final String? hostVersion;
  final int? gatewayPort;
  final bool gatewayRunning;
  final bool gatewayOnline;
  final String? gatewayError;
  final String? managerUrl;
  final String? phonePreviewUrl;
  final bool supportsNativeDialogs;
  final bool supportsAppLaunch;
  final String? platform;
  final bool previewMode;
  final bool? gatewayOwned;
  final bool defaultDevices;
  final bool relayCheckOnly;
  final bool supportsRelayCheck;
  final bool openDevices;
  final String uiEngine;

  factory HostInfoPayload.fromJson(Map<String, dynamic> map, {String fallbackMode = 'http'}) => HostInfoPayload(
    mode: _str(map['mode']) ?? fallbackMode,
    hostVersion: _str(map['hostVersion']),
    gatewayPort: map['gatewayPort'] is num ? (map['gatewayPort'] as num).toInt() : null,
    gatewayRunning: _bool(map['gatewayRunning']),
    gatewayOnline: _bool(map['gatewayOnline'], fallback: _bool(map['gatewayRunning'])),
    gatewayError: _str(map['gatewayError']),
    managerUrl: _str(map['managerUrl']),
    phonePreviewUrl: _str(map['phonePreviewUrl']),
    supportsNativeDialogs: _bool(map['supportsNativeDialogs']),
    supportsAppLaunch: _bool(map['supportsAppLaunch']),
    platform: _str(map['platform']),
    previewMode: _bool(map['previewMode']),
    gatewayOwned: map['gatewayOwned'] as bool?,
    defaultDevices: _bool(map['defaultDevices']),
    relayCheckOnly: _bool(map['relayCheckOnly']),
    supportsRelayCheck: _bool(map['supportsRelayCheck']),
    openDevices: _bool(map['openDevices']),
    uiEngine: _str(map['uiEngine']) ?? 'flutter-dsh',
  );
}

@immutable
class HostPushEvent {
  const HostPushEvent({required this.event, this.data = const {}});

  final String event; // 'gateway_changed' | 'visibility_changed' | 'host_status'
  final Map<String, dynamic> data;

  factory HostPushEvent.fromJson(Map<String, dynamic> map) => HostPushEvent(
    event: _str(map['event']) ?? '',
    data: _asNullableMap(map['data']) ?? const {},
  );
}

// --- JSON coercion helpers ---

Map<String, dynamic> _asMap(Object? v) {
  if (v is Map<String, dynamic>) return v;
  if (v is Map) return v.map((k, val) => MapEntry(k.toString(), val));
  return const {};
}

Map<String, dynamic>? _asNullableMap(Object? v) => v is Map ? _asMap(v) : null;

List<Map<String, dynamic>> _mapList(Object? v) {
  if (v is! List) return const [];
  return [
    for (final item in v)
      if (item is Map) _asMap(item),
  ];
}

List<String> _strList(Object? v) {
  if (v is! List) return const [];
  return [
    for (final item in v)
      if (item != null) item.toString(),
  ];
}

String? _str(Object? v) {
  if (v == null) return null;
  final s = v.toString();
  return s.isEmpty ? null : s;
}

String? _firstNonEmpty(List<String?> values) {
  for (final v in values) {
    if (v != null && v.trim().isNotEmpty) return v.trim();
  }
  return null;
}

int _int(Object? v, {int fallback = 0}) {
  if (v is int) return v;
  if (v is num) return v.toInt();
  if (v is String) return int.tryParse(v) ?? fallback;
  return fallback;
}

int? _nullableInt(Object? v) {
  if (v == null) return null;
  if (v is int) return v;
  if (v is num) return v.toInt();
  if (v is String) return int.tryParse(v);
  return null;
}

bool _bool(Object? v, {bool fallback = false}) {
  if (v is bool) return v;
  if (v is num) return v != 0;
  if (v is String) {
    final low = v.toLowerCase();
    if (low == 'true' || low == '1') return true;
    if (low == 'false' || low == '0') return false;
  }
  return fallback;
}
