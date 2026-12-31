// Apps & Paths page — pixel-faithful to upstream DSH Go `AgentsPage` (`DSH-Go-30-agents-1280-light.png`):
// - Centered 700px single column with generous breathing whitespace and floating top-right glass Rescan button
// - One serene grouped translucent card with ONE collapsed row per assistant by default
//   (36px colorful geometric icon tile, name + compact mode badge, concise honest status line,
//   semantic status dot + subtle action pill + rotating disclosure chevron)
// - Clicking any assistant row smoothly expands its complete binding & verification panel inline:
//   all 6 honest status indicators, deduplicated Store/exe candidates, manual path + Browse/Verify/Save/Copy/Reset,
//   and independent Claude Code CLI (Windows/WSL + confirmation modal) & Claude Desktop controls
// - Works 100% OFFLINE (even when gateway is offline!), wired directly to C# DesktopBindings.

import 'package:flutter/material.dart';

import '../desktop/desktop_bits.dart';
import '../models/workbench_models.dart';
import '../state/workbench_controller.dart';
import '../state/workbench_semantics.dart';
import '../theme/theme.dart';
import 'brand_mark.dart';

bool _isHealthyStatusOnlyProbe(WorkbenchProviderSummary? provider) {
  if (provider == null || !isStatusOnlyProviderProbe(provider)) return false;
  final st = provider.status.toLowerCase();
  return (st == 'ready' || st == 'online') && (provider.error == null || provider.error!.isEmpty);
}

class AppsPathsPage extends StatefulWidget {
  const AppsPathsPage({super.key, required this.controller});

  final WorkbenchController controller;

  @override
  State<AppsPathsPage> createState() => _AppsPathsPageState();
}

class _CardFeedback {
  const _CardFeedback({required this.tone, required this.text});

  final String tone; // 'ok' | 'err' | 'info'
  final String text;
}

class _DraftBinding {
  _DraftBinding({
    required this.controller,
    this.kind = 'exe',
    this.packageFamilyName = '',
    this.aumid = '',
  });

  final TextEditingController controller;
  String kind;
  String packageFamilyName;
  String aumid;
}

class _AppsPathsPageState extends State<AppsPathsPage> {
  final Map<String, _DraftBinding> _drafts = {};
  final Map<String, _CardFeedback?> _feedback = {};
  final Map<String, AppVerifyResponse?> _verifyResults = {};
  final Set<String> _expandedCards = <String>{};
  String? _busyKey;

  // Claude CLI runtime controls
  String _claudeRuntime = 'native';
  final TextEditingController _claudeNativeCtrl = TextEditingController();
  String _claudeWslDistro = '';
  final TextEditingController _claudeWslUserCtrl = TextEditingController();
  final TextEditingController _claudeWslExeCtrl = TextEditingController();
  final TextEditingController _claudeWslNodeCtrl = TextEditingController();
  String? _syncedScannedAt;

  @override
  void initState() {
    super.initState();
    _syncFromDiscovery(widget.controller.discovery, force: true);
    widget.controller.addListener(_onControllerUpdate);
  }

  @override
  void didUpdateWidget(AppsPathsPage oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.controller != widget.controller) {
      oldWidget.controller.removeListener(_onControllerUpdate);
      widget.controller.addListener(_onControllerUpdate);
      _syncFromDiscovery(widget.controller.discovery, force: true);
    }
  }

  void _onControllerUpdate() {
    if (!mounted) return;
    _syncFromDiscovery(widget.controller.discovery, force: false);
    setState(() {});
  }

  @override
  void dispose() {
    widget.controller.removeListener(_onControllerUpdate);
    for (final d in _drafts.values) {
      d.controller.dispose();
    }
    _claudeNativeCtrl.dispose();
    _claudeWslUserCtrl.dispose();
    _claudeWslExeCtrl.dispose();
    _claudeWslNodeCtrl.dispose();
    super.dispose();
  }

  void _toggleExpanded(String cardId) {
    setState(() {
      if (_expandedCards.contains(cardId)) {
        _expandedCards.remove(cardId);
      } else {
        _expandedCards.add(cardId);
      }
    });
  }

  _DraftBinding _ensureDraft(String card, AppBindingRecord? rec) {
    final existing = _drafts[card];
    if (existing != null) return existing;
    final path = rec?.effectivePath ?? '';
    final family = rec?.selectedPackageFamilyName ?? '';
    final aumid = rec?.selectedAumid ?? '';
    final kind = rec?.selectedKind ?? (family.isNotEmpty ? 'appx' : (rec?.candidates.firstOrNull?.kind ?? 'exe'));
    final created = _DraftBinding(
      controller: TextEditingController(text: path),
      kind: kind,
      packageFamilyName: family,
      aumid: aumid,
    );
    _drafts[card] = created;
    return created;
  }

  void _resetDraftFromRecord(String card, AppBindingRecord rec) {
    final draft = _ensureDraft(card, rec);
    draft.controller.text = rec.effectivePath;
    draft.kind = rec.selectedKind ?? (rec.selectedPackageFamilyName != null ? 'appx' : (rec.candidates.firstOrNull?.kind ?? 'exe'));
    draft.packageFamilyName = rec.selectedPackageFamilyName ?? '';
    draft.aumid = rec.selectedAumid ?? '';
  }

  void _syncFromDiscovery(AppsDiscoveryPayload? disc, {required bool force}) {
    if (disc == null) return;
    final tag = '${disc.scannedAt ?? ''}|${disc.codex.selectedPath}|${disc.antigravity.selectedPath}|${disc.claudeEnv?.runtime}';
    if (!force && tag == _syncedScannedAt) return;
    _syncedScannedAt = tag;

    for (final entry in [
      ('codex', disc.codex),
      ('antigravity', disc.antigravity),
      ('claudeDesktop', disc.effectiveClaudeDesktop),
    ]) {
      final existing = _drafts[entry.$1];
      if (existing == null || existing.controller.text.isEmpty || force) {
        _resetDraftFromRecord(entry.$1, entry.$2);
      }
    }

    final env = disc.claudeEnv;
    if (env != null) {
      _claudeRuntime = env.runtime == 'wsl' ? 'wsl' : 'native';
      _claudeNativeCtrl.text = env.nativeExecutable ?? '';
      _claudeWslDistro = env.wslDistribution ?? (env.wslDistrosAvailable.isNotEmpty ? env.wslDistrosAvailable.first : '');
      _claudeWslUserCtrl.text = env.wslUser ?? '';
      _claudeWslExeCtrl.text = env.wslExecutable ?? '';
      _claudeWslNodeCtrl.text = env.wslNodeExecutable ?? '';
    }
  }

  void _selectCandidate(String card, AppCandidate cand) {
    final draft = _ensureDraft(card, null);
    setState(() {
      draft.controller.text = cand.path;
      draft.kind = cand.kind;
      draft.packageFamilyName = cand.packageFamilyName ?? '';
      draft.aumid = cand.aumid ?? '';
      _verifyResults[card] = null;
      _feedback[card] = _CardFeedback(
        tone: 'info',
        text: '已选中候选：${cand.productName}${cand.version != null ? ' (v${cand.version})' : ''}，点击“校验路径”或“保存绑定”生效。',
      );
    });
  }

  Future<void> _handleBrowse(String appKey, String card, AppBindingRecord? rec) async {
    final draft = _ensureDraft(card, rec);
    setState(() => _busyKey = '$card:browse');
    try {
      final res = await widget.controller.browseAppPath(appKey, currentPath: draft.controller.text);
      if (!mounted) return;
      if (res.cancelled) {
        setState(() => _feedback[card] = const _CardFeedback(tone: 'info', text: '已取消选择，原有绑定未变更。'));
      } else if (res.ok && (res.path?.isNotEmpty ?? false)) {
        setState(() {
          draft.controller.text = res.path!;
          draft.kind = 'exe';
          draft.packageFamilyName = '';
          draft.aumid = '';
          _verifyResults[card] = null;
          _feedback[card] = const _CardFeedback(tone: 'info', text: '已选择本地路径，请校验后保存绑定。');
        });
      } else {
        setState(() => _feedback[card] = _CardFeedback(tone: 'err', text: res.error ?? '未能打开文件选择器。'));
      }
    } finally {
      if (mounted) setState(() => _busyKey = null);
    }
  }

  Future<void> _handleVerify(
    String appKey,
    String card, {
    String? pathOverride,
    String? runtimeOverride,
  }) async {
    final draft = _ensureDraft(card, null);
    final targetPath = (pathOverride ?? draft.controller.text).trim();
    setState(() => _busyKey = '$card:verify');
    try {
      final res = await widget.controller.verifyAppPath(
        app: appKey,
        path: targetPath,
        kind: pathOverride == null ? draft.kind : null,
        packageFamilyName: pathOverride == null && draft.packageFamilyName.isNotEmpty ? draft.packageFamilyName : null,
        aumid: pathOverride == null && draft.aumid.isNotEmpty ? draft.aumid : null,
        runtime: runtimeOverride,
      );
      if (!mounted) return;
      setState(() {
        _verifyResults[card] = res;
        if (res.ok && res.verified) {
          if (pathOverride == null && (res.resolvedPath ?? res.path)?.isNotEmpty == true) {
            draft.controller.text = (res.resolvedPath ?? res.path)!;
          }
          _feedback[card] = _CardFeedback(
            tone: 'ok',
            text:
                '校验通过：${res.verificationLabel ?? res.publisher ?? '已通过官方身份与签名校验'}${res.version != null ? ' · v${res.version}' : ''}',
          );
        } else {
          _feedback[card] = _CardFeedback(
            tone: 'err',
            text: res.error ?? res.verificationError ?? '路径未通过可信校验，未修改已有绑定。',
          );
        }
      });
    } finally {
      if (mounted) setState(() => _busyKey = null);
    }
  }

  Future<void> _handleSave(String card, Map<String, dynamic> req) async {
    setState(() => _busyKey = '$card:save');
    try {
      final res = await widget.controller.saveAppBinding(req);
      if (!mounted) return;
      if (res.needsConfirmation) {
        final confirmed = await _showClaudeRuntimeConfirmDialog(
          res.warning ?? '切换 Claude 运行环境可能影响现有活动会话或项目授权，确认继续保存吗？',
        );
        if (!mounted) return;
        if (confirmed == true) {
          await _handleSave(card, {...req, 'confirmRuntimeSwitch': true});
        } else {
          setState(() {
            _feedback[card] = const _CardFeedback(tone: 'info', text: '已取消切换，原有 Claude 运行环境未修改。');
          });
        }
        return;
      }
      if (res.ok) {
        if (res.discovery != null) {
          _syncFromDiscovery(res.discovery, force: true);
        }
        setState(() {
          _verifyResults[card] = null;
          _feedback[card] = const _CardFeedback(tone: 'ok', text: '绑定已验证并原子保存，重启后仍然生效。');
        });
      } else {
        setState(() {
          _feedback[card] = _CardFeedback(tone: 'err', text: res.error ?? '保存绑定失败，原有有效绑定保持不变。');
        });
      }
    } finally {
      if (mounted) setState(() => _busyKey = null);
    }
  }

  Future<bool?> _showClaudeRuntimeConfirmDialog(String warning) {
    return showDialog<bool>(
      context: context,
      builder: (ctx) {
        final theme = Theme.of(ctx);
        final colors = DshColors.of(ctx);
        return AlertDialog(
          key: const ValueKey('claude-switch-confirm-modal'),
          title: Row(
            children: [
              Icon(AppIcons.stale, size: 20, color: colors.warning),
              const SizedBox(width: 8),
              const Expanded(child: Text('确认切换 Claude 运行环境')),
            ],
          ),
          content: Text(sanitizePlainText(warning), style: theme.textTheme.bodyMedium),
          actions: [
            OutlinedButton(
              key: const ValueKey('claude-switch-cancel-btn'),
              onPressed: () => Navigator.of(ctx).pop(false),
              child: const Text('取消（保持原配置）'),
            ),
            FilledButton(
              key: const ValueKey('claude-switch-confirm-btn'),
              onPressed: () => Navigator.of(ctx).pop(true),
              child: const Text('确认切换并保存'),
            ),
          ],
        );
      },
    );
  }

  Future<void> _handleResetAuto(String appKey, String card) async {
    setState(() => _busyKey = '$card:reset');
    try {
      final res = await widget.controller.resetAppAuto(appKey);
      if (!mounted) return;
      if (res.ok) {
        if (res.discovery != null) {
          _syncFromDiscovery(res.discovery, force: true);
        }
        setState(() {
          _verifyResults[card] = null;
          _feedback[card] = _CardFeedback(
            tone: 'ok',
            text: res.message ?? '已恢复该应用的自动发现，其余应用绑定与 Claude 项目授权未受影响。',
          );
        });
      } else {
        setState(() => _feedback[card] = _CardFeedback(tone: 'err', text: res.error ?? '恢复自动发现失败。'));
      }
    } finally {
      if (mounted) setState(() => _busyKey = null);
    }
  }

  Future<void> _handleLaunch(String appKey, String card) async {
    setState(() => _busyKey = '$card:launch');
    try {
      final res = await widget.controller.launchApp(appKey);
      if (!mounted) return;
      setState(() {
        _feedback[card] = _CardFeedback(
          tone: res.ok ? 'ok' : 'err',
          text: res.ok ? (res.message ?? '已触发启动/聚焦该软件。') : (res.error ?? '未能启动软件，请先核实绑定路径。'),
        );
      });
    } finally {
      if (mounted) setState(() => _busyKey = null);
    }
  }

  Future<void> _handleCopy(String card, String text) async {
    if (text.trim().isEmpty) {
      setState(() => _feedback[card] = const _CardFeedback(tone: 'info', text: '当前没有可复制的路径。'));
      return;
    }
    final res = await widget.controller.copyText(text.trim());
    if (!mounted) return;
    setState(() {
      _feedback[card] = _CardFeedback(
        tone: res.ok ? 'ok' : 'err',
        text: res.ok ? (res.message ?? '已复制路径到剪贴板。') : (res.error ?? '复制失败。'),
      );
    });
  }

  WorkbenchProviderSummary? _providerFor(String appKey) {
    final providers = widget.controller.snapshot?.providers ?? const <WorkbenchProviderSummary>[];
    final target = WorkbenchAgent.parse(appKey);
    for (final p in providers) {
      if (p.agent == target) return p;
    }
    return null;
  }

  Color _rowDotColor(BuildContext context, AppBindingRecord rec, WorkbenchProviderSummary? provider) {
    final colors = DshColors.of(context);
    if (rec.bindingStatus == 'invalid') return colors.danger;
    if (!rec.discovered) return colors.textDisabled;
    if (rec.bridgeConnected && rec.sessionsReadable) return colors.success;
    final providerUnverified = !widget.controller.gatewayOnline ||
        (provider != null &&
            !_isHealthyStatusOnlyProbe(provider) &&
            (provider.partial || provider.status == 'degraded'));
    if (providerUnverified || !rec.bridgeConnected || !rec.sessionsReadable) return colors.warning;
    return colors.success;
  }

  String _conciseStatusSubtitle({
    required AppBindingRecord record,
    required WorkbenchProviderSummary? provider,
    String? extraSource,
  }) {
    final providerUnverified = !widget.controller.gatewayOnline ||
        (provider != null &&
            !_isHealthyStatusOnlyProbe(provider) &&
            (provider.partial || provider.status == 'degraded'));

    if (record.bindingStatus == 'invalid') {
      return sanitizePlainText(record.bindingInvalidReason, '手动绑定已失效 · 点击重新校验或恢复自动');
    }
    if (!record.discovered) {
      return '未发现安装 · 点击配置本机路径';
    }

    final parts = <String>[];
    if (record.displayVersion != null && record.displayVersion!.trim().isNotEmpty) {
      parts.add('v${record.displayVersion!.trim()}');
    }
    if (extraSource != null && extraSource.trim().isNotEmpty) {
      parts.add(extraSource.trim());
    } else if (record.candidates.isNotEmpty) {
      final firstSource = record.candidates.first.source.trim();
      if (firstSource.isNotEmpty) parts.add(firstSource);
    }

    final bridgeText = record.bridgeConnected
        ? '桥接已连通'
        : (providerUnverified ? '桥接待核实' : '桥接未连接');
    final sessionsText = record.sessionsReadable
        ? '可读到会话'
        : (providerUnverified ? '会话待核实' : '无法读取会话');
    parts.add(bridgeText);
    parts.add(sessionsText);
    return parts.join(' · ');
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final colors = DshColors.of(context);
    final ctrl = widget.controller;
    final discovery = ctrl.discovery;

    final discoveredCount = discovery == null
        ? 0
        : [discovery.codex, discovery.antigravity, discovery.claude].where((r) => r.discovered).length;
    final connectedCount = discovery == null
        ? 0
        : [discovery.codex, discovery.antigravity, discovery.claude].where((r) => r.bridgeConnected).length;
    final subtitleText = discovery == null
        ? '这台电脑 · 正在读取本机可信安装'
        : [
            '这台电脑',
            '$discoveredCount 个已发现',
            if (ctrl.gatewayOnline) '$connectedCount 个已连通' else '网关离线（支持本地校验绑定）',
          ].join(' · ');

    return Stack(
      children: [
        LayoutBuilder(
          builder: (context, constraints) {
            final hPad = ((constraints.maxWidth - 700.0) / 2).clamp(24.0, double.infinity);
            return SingleChildScrollView(
              key: const ValueKey('apps-paths-panel'),
              padding: EdgeInsets.fromLTRB(hPad, 44, hPad, 40),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  Text('应用与路径', style: theme.textTheme.headlineLarge),
                  const SizedBox(height: 5),
                  Text(
                    subtitleText,
                    style: theme.textTheme.bodyMedium?.copyWith(color: colors.textTertiary, fontSize: 13.5),
                  ),
                  const SizedBox(height: 22),
                  if (discovery?.configWarning != null && discovery!.configWarning!.isNotEmpty) ...[
                    _InlineAlert(
                      tone: 'warn',
                      title: '本地绑定配置提示',
                      body: sanitizePlainText(discovery.configWarning),
                    ),
                    const SizedBox(height: 16),
                  ],
                  if (discovery == null)
                    GlassSurface(
                      tier: GlassTier.card,
                      borderRadius: AppShape.radiusLg,
                      padding: const EdgeInsets.symmetric(vertical: 44, horizontal: 24),
                      child: Center(
                        child: Text(
                          ctrl.scanningApps ? '正在异步扫描本机可信安装…' : '点击右上角刷新按钮扫描本机可信安装',
                          style: theme.textTheme.bodyMedium?.copyWith(color: colors.textTertiary),
                        ),
                      ),
                    )
                  else ...[
                    // Main serene grouped card for the 3 assistants (matching DSH-Go-30-agents-1280-light.png).
                    GlassSurface(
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
                              children: [
                                _buildExpandableAssistantRow(
                                  cardId: 'codex',
                                  appKey: 'codex',
                                  agent: WorkbenchAgent.codex,
                                  record: discovery.codex,
                                  title: discovery.codex.label,
                                  expandedBuilder: () => _buildStandardExpandedBody(
                                    cardId: 'codex',
                                    appKey: 'codex',
                                    record: discovery.codex,
                                    hintText: '支持 Microsoft Store 应用包（跨升级包身份）与官方签名可执行程序。',
                                  ),
                                ),
                                Divider(
                                  height: 1,
                                  thickness: 0.5,
                                  indent: 64,
                                  endIndent: 16,
                                  color: DshSurfaces.of(context).card.hairline,
                                ),
                                _buildExpandableAssistantRow(
                                  cardId: 'claude',
                                  appKey: 'claudeDesktop',
                                  agent: WorkbenchAgent.claude,
                                  record: discovery.claude,
                                  title: 'Claude',
                                  extraSource: discovery.claudeEnv == null
                                      ? null
                                      : (discovery.claudeEnv!.runtime == 'wsl'
                                            ? 'WSL (${discovery.claudeEnv!.wslDistribution ?? 'Linux'})'
                                            : 'Windows 原生'),
                                  launchEnabledOverride: discovery.effectiveClaudeDesktop.bindingStatus != 'invalid' &&
                                      (discovery.effectiveClaudeDesktop.discovered ||
                                          (discovery.effectiveClaudeDesktop.selectedPath?.isNotEmpty ?? false)),
                                  expandedBuilder: () => _buildClaudeExpandedBody(discovery),
                                ),
                                Divider(
                                  height: 1,
                                  thickness: 0.5,
                                  indent: 64,
                                  endIndent: 16,
                                  color: DshSurfaces.of(context).card.hairline,
                                ),
                                _buildExpandableAssistantRow(
                                  cardId: 'antigravity',
                                  appKey: 'antigravity',
                                  agent: WorkbenchAgent.antigravity,
                                  record: discovery.antigravity,
                                  title: discovery.antigravity.label,
                                  expandedBuilder: () => _buildStandardExpandedBody(
                                    cardId: 'antigravity',
                                    appKey: 'antigravity',
                                    record: discovery.antigravity,
                                    hintText: '独立展示安装路径与 Sidecar/Hook 桥接状态，不误判外部实例。',
                                  ),
                                ),
                              ],
                            ),
                          ),
                        ),
                      ),
                    ),
                    const SizedBox(height: 26),
                    // Secondary grouped card ("更多能力", matching upstream "更多 Agent").
                    Padding(
                      padding: const EdgeInsets.fromLTRB(8, 0, 8, 8),
                      child: Text(
                        '更多能力',
                        style: theme.textTheme.labelMedium?.copyWith(
                          color: colors.textTertiary,
                          fontWeight: FontWeight.w500,
                        ),
                      ),
                    ),
                    _buildOptionalCapabilitiesCard(ctrl.snapshot?.optionalCapabilities),
                    const SizedBox(height: 16),
                    Padding(
                      padding: const EdgeInsets.symmetric(horizontal: 8),
                      child: Text(
                        '仅检查本机可信安装与进程，不遍历全盘或唤醒休眠 WSL。上次扫描：${formatExactDateTime(discovery.scannedAt)}',
                        style: theme.textTheme.bodySmall?.copyWith(color: colors.textTertiary, fontSize: 12),
                      ),
                    ),
                  ],
                ],
              ),
            );
          },
        ),
        // Floating top-right circular glass Rescan button (44px, exact match to DSH-Go-30-agents-1280-light.png).
        Positioned(
          top: 12,
          right: 16,
          child: GlassCircleButton(
            key: const ValueKey('apps-rescan-btn'),
            icon: AppIcons.refresh,
            size: 44,
            iconSize: 20,
            busy: ctrl.scanningApps,
            tooltip: '重新扫描本机应用（上次扫描：${formatExactDateTime(discovery?.scannedAt)}）',
            onPressed: () => ctrl.scanApps(force: true),
          ),
        ),
      ],
    );
  }

  Widget _buildExpandableAssistantRow({
    required String cardId,
    required String appKey,
    required WorkbenchAgent agent,
    required AppBindingRecord record,
    required String title,
    String? extraSource,
    bool? launchEnabledOverride,
    required Widget Function() expandedBuilder,
  }) {
    final theme = Theme.of(context);
    final colors = DshColors.of(context);
    final expanded = _expandedCards.contains(cardId);
    final provider = _providerFor(cardId);
    final badge = bindingStatusDisplay(record);
    final dotColor = _rowDotColor(context, record, provider);
    final subtitle = _conciseStatusSubtitle(record: record, provider: provider, extraSource: extraSource);
    final isInvalid = record.bindingStatus == 'invalid';
    final canLaunch = launchEnabledOverride ??
        (!isInvalid &&
            (record.pathVerified ||
                record.discovered ||
                (record.selectedPath?.isNotEmpty ?? false) ||
                (record.selectedAumid?.isNotEmpty ?? false)));

    return Column(
      key: ValueKey('app-card-$cardId'),
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        InkWell(
          key: ValueKey('app-row-$cardId'),
          onTap: () => _toggleExpanded(cardId),
          child: Padding(
            padding: const EdgeInsets.fromLTRB(16, 13, 14, 13),
            child: Row(
              children: [
                AssistantIconTile(agent: agent, size: 36),
                const SizedBox(width: 12),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Row(
                        children: [
                          Flexible(
                            child: Text(
                              title,
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: theme.textTheme.bodyLarge?.copyWith(fontSize: 15, fontWeight: FontWeight.w500),
                            ),
                          ),
                          const SizedBox(width: 8),
                          _CompactModeTag(label: badge.label, kind: badge.kind),
                        ],
                      ),
                      const SizedBox(height: 2),
                      Text(
                        subtitle,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: theme.textTheme.bodySmall?.copyWith(
                          color: isInvalid ? colors.danger : colors.textTertiary,
                          fontSize: 12.5,
                        ),
                      ),
                    ],
                  ),
                ),
                const SizedBox(width: 10),
                StatusDot(color: dotColor, size: 7),
                const SizedBox(width: 10),
                if (canLaunch)
                  _RowActionPill(
                    key: ValueKey('launch-app-$cardId'),
                    label: _busyKey == '$cardId:launch' ? '启动中…' : '启动',
                    primary: record.bridgeConnected,
                    onPressed: _busyKey == '$cardId:launch' ? null : () => _handleLaunch(appKey, cardId),
                  )
                else
                  _RowActionPill(
                    key: ValueKey('configure-app-$cardId'),
                    label: expanded ? '收起' : '配置',
                    primary: false,
                    onPressed: () => _toggleExpanded(cardId),
                  ),
                const SizedBox(width: 6),
                AnimatedRotation(
                  turns: expanded ? 0.25 : 0.0,
                  duration: AppMotion.of(context, AppMotion.quick),
                  curve: AppMotion.std,
                  child: Icon(AppIcons.arrowRight, size: 18, color: colors.textDisabled),
                ),
              ],
            ),
          ),
        ),
        AnimatedSize(
          duration: AppMotion.of(context, AppMotion.standard),
          curve: AppMotion.std,
          alignment: Alignment.topCenter,
          child: expanded
              ? Container(
                  decoration: BoxDecoration(
                    color: theme.brightness == Brightness.dark
                        ? Colors.white.withValues(alpha: 0.03)
                        : theme.colorScheme.onSurface.withValues(alpha: 0.025),
                    border: Border(
                      top: BorderSide(color: DshSurfaces.of(context).card.hairline, width: 0.5),
                    ),
                  ),
                  padding: const EdgeInsets.fromLTRB(18, 14, 18, 18),
                  child: expandedBuilder(),
                )
              : const SizedBox.shrink(),
        ),
      ],
    );
  }

  Widget _buildStandardExpandedBody({
    required String cardId,
    required String appKey,
    required AppBindingRecord record,
    required String hintText,
  }) {
    final theme = Theme.of(context);
    final colors = DshColors.of(context);
    final draft = _ensureDraft(cardId, record);
    final fb = _feedback[cardId];
    final verifyRes = _verifyResults[cardId];

    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Text(hintText, style: theme.textTheme.bodySmall?.copyWith(color: colors.textTertiary)),
        const SizedBox(height: 10),
        _SixStatusStrip(
          record: record,
          gatewayOnline: widget.controller.gatewayOnline,
          provider: _providerFor(cardId),
        ),
        if (record.bindingStatus == 'invalid') ...[
          const SizedBox(height: 12),
          _InlineAlert(
            tone: 'err',
            title: '已保存的手动绑定已失效',
            body:
                '${sanitizePlainText(record.bindingInvalidReason, '原绑定文件已移动、删除或未通过签名校验。')} 系统未静默回退到其他程序；请重新校验保存有效路径，或点击“恢复自动”。',
          ),
        ],
        if (record.bridgeNote != null || record.multiInstanceNote != null) ...[
          const SizedBox(height: 10),
          for (final note in [record.bridgeNote, record.multiInstanceNote])
            if (note != null && note.isNotEmpty)
              Padding(
                padding: const EdgeInsets.only(bottom: 4),
                child: Row(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Icon(AppIcons.info, size: 14, color: colors.textTertiary),
                    const SizedBox(width: 6),
                    Expanded(
                      child: Text(
                        sanitizePlainText(note),
                        style: theme.textTheme.bodySmall?.copyWith(color: colors.textTertiary),
                      ),
                    ),
                  ],
                ),
              ),
        ],
        const SizedBox(height: 14),
        Text('自动发现的候选 (${record.candidates.length})', style: theme.textTheme.labelMedium),
        if (record.selectedPath != null && record.selectedPath!.isNotEmpty) ...[
          const SizedBox(height: 4),
          SelectableText(
            '当前生效：${record.selectedPath!}',
            style: AppType.mono(size: 11.5, color: colors.textTertiary),
          ),
        ],
        const SizedBox(height: 8),
        _CandidateList(
          candidates: record.candidates,
          selectedPath: draft.controller.text,
          selectedFamily: draft.packageFamilyName,
          onSelect: (cand) => _selectCandidate(cardId, cand),
        ),
        const SizedBox(height: 12),
        Text(
          '手动指定绝对路径（完整展示，支持包含空格与中文字符的本机路径）',
          style: theme.textTheme.labelSmall?.copyWith(color: colors.textTertiary),
        ),
        const SizedBox(height: 6),
        Row(
          children: [
            Expanded(
              child: TextField(
                key: ValueKey('path-input-$cardId'),
                controller: draft.controller,
                style: AppType.mono(size: 12.5, color: theme.colorScheme.onSurface),
                onChanged: (_) {
                  draft.kind = 'exe';
                  draft.packageFamilyName = '';
                  draft.aumid = '';
                  setState(() => _verifyResults[cardId] = null);
                },
                decoration: InputDecoration(
                  hintText: cardId == 'codex'
                      ? r'例如：C:\Program Files\Codex\Codex.exe 或选择上方 Store 候选'
                      : r'例如：C:\Users\<用户>\AppData\Local\Programs\Antigravity\Antigravity.exe',
                ),
              ),
            ),
            const SizedBox(width: 8),
            OutlinedButton.icon(
              key: ValueKey('browse-btn-$cardId'),
              onPressed: _busyKey == '$cardId:browse' ? null : () => _handleBrowse(appKey, cardId, record),
              icon: const Icon(AppIcons.folder, size: 15),
              label: const Text('浏览文件…'),
            ),
          ],
        ),
        const SizedBox(height: 10),
        Wrap(
          spacing: 8,
          runSpacing: 8,
          children: [
            OutlinedButton.icon(
              key: ValueKey('verify-btn-$cardId'),
              onPressed: _busyKey == '$cardId:verify' ||
                      (draft.controller.text.trim().isEmpty && draft.packageFamilyName.isEmpty)
                  ? null
                  : () => _handleVerify(appKey, cardId),
              icon: const Icon(AppIcons.verify, size: 15),
              label: Text(_busyKey == '$cardId:verify' ? '校验中…' : '校验路径'),
            ),
            FilledButton.icon(
              key: ValueKey('save-btn-$cardId'),
              onPressed: _busyKey == '$cardId:save' ||
                      (draft.controller.text.trim().isEmpty && draft.packageFamilyName.isEmpty)
                  ? null
                  : () => _handleSave(cardId, {
                        'app': appKey,
                        'mode': 'manual',
                        'kind': draft.kind,
                        'path': draft.controller.text.trim(),
                        if (draft.packageFamilyName.isNotEmpty) 'packageFamilyName': draft.packageFamilyName,
                        if (draft.aumid.isNotEmpty) 'aumid': draft.aumid,
                      }),
              icon: const Icon(AppIcons.save, size: 15),
              label: Text(_busyKey == '$cardId:save' ? '保存中…' : '保存绑定'),
            ),
            TextButton.icon(
              key: ValueKey('copy-btn-$cardId'),
              onPressed: () =>
                  _handleCopy(cardId, draft.controller.text.isNotEmpty ? draft.controller.text : (record.selectedPath ?? '')),
              icon: const Icon(AppIcons.copy, size: 14),
              label: const Text('复制路径'),
            ),
            TextButton.icon(
              key: ValueKey('reset-btn-$cardId'),
              onPressed: _busyKey == '$cardId:reset' ? null : () => _handleResetAuto(appKey, cardId),
              icon: const Icon(AppIcons.reset, size: 15),
              label: const Text('恢复自动'),
            ),
          ],
        ),
        if (verifyRes != null) ...[
          const SizedBox(height: 10),
          _VerifyResultBox(result: verifyRes),
        ],
        if (fb != null) ...[
          const SizedBox(height: 8),
          _FeedbackLine(feedback: fb),
        ],
      ],
    );
  }

  Widget _buildClaudeExpandedBody(AppsDiscoveryPayload discovery) {
    final theme = Theme.of(context);
    final colors = DshColors.of(context);
    final claudeRec = discovery.claude;
    final env = discovery.claudeEnv;
    final desktopRec = discovery.effectiveClaudeDesktop;
    final desktopDraft = _ensureDraft('claudeDesktop', desktopRec);
    final deskBadge = bindingStatusDisplay(desktopRec);

    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Row(
          children: [
            Expanded(
              child: Text(
                'Claude Desktop 与 Claude Code CLI（Windows 原生 / WSL）独立管理，复用既有项目授权。',
                style: theme.textTheme.bodySmall?.copyWith(color: colors.textTertiary),
              ),
            ),
            const SizedBox(width: 8),
            TextButton.icon(
              key: const ValueKey('open-claude-dialog-btn'),
              onPressed: () async {
                final res = await widget.controller.openClaudeDialog();
                if (!mounted) return;
                setState(() {
                  _feedback['claudeCli'] = _CardFeedback(
                    tone: res.ok ? 'ok' : 'err',
                    text: res.ok ? (res.message ?? '已打开 Claude 设置窗口。') : (res.error ?? '未能打开设置窗口。'),
                  );
                });
              },
              icon: const Icon(AppIcons.settings, size: 14),
              label: const Text('打开原有设置'),
            ),
          ],
        ),
        const SizedBox(height: 10),
        _SixStatusStrip(
          record: claudeRec,
          gatewayOnline: widget.controller.gatewayOnline,
          provider: _providerFor('claude'),
        ),
        const SizedBox(height: 14),
        // Claude Code CLI (Windows Native / WSL) sub-panel
        GlassSurface(
          tier: GlassTier.card,
          borderRadius: AppShape.radiusMd,
          padding: const EdgeInsets.all(14),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Row(
                children: [
                  const Icon(AppIcons.terminal, size: 16),
                  const SizedBox(width: 8),
                  Expanded(
                    child: Text('Claude Code CLI（Windows 原生 / WSL）', style: theme.textTheme.titleSmall),
                  ),
                ],
              ),
              const SizedBox(height: 10),
              Wrap(
                spacing: 8,
                children: [
                  ChoiceChip(
                    key: const ValueKey('claude-runtime-native'),
                    label: const Text('Windows 原生 CLI'),
                    selected: _claudeRuntime == 'native',
                    onSelected: (_) => setState(() => _claudeRuntime = 'native'),
                  ),
                  ChoiceChip(
                    key: const ValueKey('claude-runtime-wsl'),
                    label: const Text('WSL Linux CLI'),
                    selected: _claudeRuntime == 'wsl',
                    onSelected: (_) => setState(() => _claudeRuntime = 'wsl'),
                  ),
                ],
              ),
              const SizedBox(height: 12),
              if (_claudeRuntime == 'native') ...[
                Text(
                  'Windows CLI 程序路径（claude.exe 或官方 cli.js）',
                  style: theme.textTheme.labelSmall?.copyWith(color: colors.textTertiary),
                ),
                const SizedBox(height: 6),
                Row(
                  children: [
                    Expanded(
                      child: TextField(
                        key: const ValueKey('claude-native-path-input'),
                        controller: _claudeNativeCtrl,
                        style: AppType.mono(size: 12.5, color: theme.colorScheme.onSurface),
                        decoration: const InputDecoration(hintText: '留空使用自动发现，或指定本机 claude.exe / cli.js'),
                      ),
                    ),
                    const SizedBox(width: 8),
                    OutlinedButton.icon(
                      onPressed: () async {
                        final res = await widget.controller.browseAppPath('claudeCli', currentPath: _claudeNativeCtrl.text);
                        if (mounted && res.ok && (res.path?.isNotEmpty ?? false)) {
                          setState(() => _claudeNativeCtrl.text = res.path!);
                        }
                      },
                      icon: const Icon(AppIcons.folder, size: 15),
                      label: const Text('浏览…'),
                    ),
                  ],
                ),
                if (env != null && env.nativeProjects.isNotEmpty) ...[
                  const SizedBox(height: 10),
                  _AuthorizedProjectsRow(title: '已授权 Windows 项目', projects: env.nativeProjects),
                ],
              ] else ...[
                LayoutBuilder(
                  builder: (context, wslBox) {
                    final distroField = Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text('WSL 发行版（只读枚举，不唤醒休眠）', style: theme.textTheme.labelSmall?.copyWith(color: colors.textTertiary)),
                        const SizedBox(height: 6),
                        DropdownButtonFormField<String>(
                          key: const ValueKey('claude-wsl-distro-select'),
                          isExpanded: true,
                          initialValue: (env?.wslDistrosAvailable.contains(_claudeWslDistro) ?? false) ? _claudeWslDistro : null,
                          items: [
                            for (final d in env?.wslDistrosAvailable ?? const <String>[])
                              DropdownMenuItem<String>(
                                value: d,
                                child: Text(d, maxLines: 1, overflow: TextOverflow.ellipsis),
                              ),
                          ],
                          onChanged: (v) => setState(() => _claudeWslDistro = v ?? ''),
                          decoration: const InputDecoration(hintText: '选择已安装的 WSL 发行版'),
                        ),
                      ],
                    );
                    final userField = Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text('Linux 用户名', style: theme.textTheme.labelSmall?.copyWith(color: colors.textTertiary)),
                        const SizedBox(height: 6),
                        TextField(
                          key: const ValueKey('claude-wsl-user-input'),
                          controller: _claudeWslUserCtrl,
                          style: AppType.mono(size: 12.5, color: theme.colorScheme.onSurface),
                          decoration: const InputDecoration(hintText: '例如：ubuntu'),
                        ),
                      ],
                    );
                    if (wslBox.maxWidth >= 460) {
                      return Row(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Expanded(child: distroField),
                          const SizedBox(width: 12),
                          Expanded(child: userField),
                        ],
                      );
                    }
                    return Column(
                      crossAxisAlignment: CrossAxisAlignment.stretch,
                      children: [
                        distroField,
                        const SizedBox(height: 10),
                        userField,
                      ],
                    );
                  },
                ),
                const SizedBox(height: 10),
                Text(
                  'WSL 内 Linux Claude 程序路径（必须为 Linux 绝对路径，不可填 C:\\）',
                  style: theme.textTheme.labelSmall?.copyWith(color: colors.textTertiary),
                ),
                const SizedBox(height: 6),
                TextField(
                  key: const ValueKey('claude-wsl-exe-input'),
                  controller: _claudeWslExeCtrl,
                  style: AppType.mono(size: 12.5, color: theme.colorScheme.onSurface),
                  decoration: const InputDecoration(hintText: '例如：/home/user/.local/bin/claude'),
                ),
                const SizedBox(height: 10),
                Text('WSL 内 Node 路径（可选）', style: theme.textTheme.labelSmall?.copyWith(color: colors.textTertiary)),
                const SizedBox(height: 6),
                TextField(
                  controller: _claudeWslNodeCtrl,
                  style: AppType.mono(size: 12.5, color: theme.colorScheme.onSurface),
                  decoration: const InputDecoration(hintText: '例如：/usr/bin/node'),
                ),
                if (env != null && env.wslProjects.isNotEmpty) ...[
                  const SizedBox(height: 10),
                  _AuthorizedProjectsRow(title: '已授权 WSL 项目', projects: env.wslProjects),
                ],
              ],
              const SizedBox(height: 12),
              Wrap(
                spacing: 8,
                runSpacing: 8,
                children: [
                  OutlinedButton.icon(
                    key: const ValueKey('verify-btn-claudeCli'),
                    onPressed: _busyKey == 'claudeCli:verify'
                        ? null
                        : () => _handleVerify(
                              'claudeCli',
                              'claudeCli',
                              pathOverride: _claudeRuntime == 'wsl' ? _claudeWslExeCtrl.text : _claudeNativeCtrl.text,
                              runtimeOverride: _claudeRuntime,
                            ),
                    icon: const Icon(AppIcons.verify, size: 15),
                    label: const Text('校验 CLI 路径'),
                  ),
                  FilledButton.icon(
                    key: const ValueKey('save-btn-claudeCli'),
                    onPressed: _busyKey == 'claudeCli:save'
                        ? null
                        : () => _handleSave('claudeCli', {
                              'app': 'claudeCli',
                              'mode': 'manual',
                              'runtime': _claudeRuntime,
                              if (_claudeRuntime == 'native') ...{
                                'path': _claudeNativeCtrl.text.trim(),
                                'executablePath': _claudeNativeCtrl.text.trim(),
                              } else ...{
                                'path': _claudeWslExeCtrl.text.trim(),
                                'executablePath': _claudeWslExeCtrl.text.trim(),
                                'wslDistribution': _claudeWslDistro.trim(),
                                'wslUser': _claudeWslUserCtrl.text.trim(),
                                'wslExecutable': _claudeWslExeCtrl.text.trim(),
                                'wslNodeExecutable': _claudeWslNodeCtrl.text.trim(),
                              },
                            }),
                    icon: const Icon(AppIcons.save, size: 15),
                    label: const Text('保存 CLI 环境'),
                  ),
                  TextButton.icon(
                    key: const ValueKey('reset-btn-claudeCli'),
                    onPressed: _busyKey == 'claudeCli:reset' ? null : () => _handleResetAuto('claudeCli', 'claudeCli'),
                    icon: const Icon(AppIcons.reset, size: 15),
                    label: const Text('恢复自动'),
                  ),
                ],
              ),
              if (_verifyResults['claudeCli'] != null) ...[
                const SizedBox(height: 10),
                _VerifyResultBox(result: _verifyResults['claudeCli']!),
              ],
              if (_feedback['claudeCli'] != null) ...[
                const SizedBox(height: 8),
                _FeedbackLine(feedback: _feedback['claudeCli']!),
              ],
            ],
          ),
        ),
        const SizedBox(height: 12),
        // Claude Desktop independent binding sub-panel
        GlassSurface(
          tier: GlassTier.card,
          borderRadius: AppShape.radiusMd,
          padding: const EdgeInsets.all(14),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Row(
                children: [
                  Expanded(child: Text('Claude Desktop 桌面端', style: theme.textTheme.titleSmall)),
                  _CompactModeTag(label: deskBadge.label, kind: deskBadge.kind),
                ],
              ),
              const SizedBox(height: 8),
              _CandidateList(
                candidates: desktopRec.candidates,
                selectedPath: desktopDraft.controller.text,
                selectedFamily: desktopDraft.packageFamilyName,
                onSelect: (c) => _selectCandidate('claudeDesktop', c),
              ),
              const SizedBox(height: 10),
              Row(
                children: [
                  Expanded(
                    child: TextField(
                      key: const ValueKey('path-input-claudeDesktop'),
                      controller: desktopDraft.controller,
                      style: AppType.mono(size: 12.5, color: theme.colorScheme.onSurface),
                      decoration: const InputDecoration(hintText: 'Claude Desktop 可执行文件绝对路径'),
                    ),
                  ),
                  const SizedBox(width: 8),
                  OutlinedButton.icon(
                    onPressed: () => _handleBrowse('claudeDesktop', 'claudeDesktop', desktopRec),
                    icon: const Icon(AppIcons.folder, size: 15),
                    label: const Text('浏览…'),
                  ),
                ],
              ),
              const SizedBox(height: 10),
              Wrap(
                spacing: 8,
                runSpacing: 8,
                children: [
                  OutlinedButton.icon(
                    onPressed: desktopDraft.controller.text.trim().isEmpty
                        ? null
                        : () => _handleVerify('claudeDesktop', 'claudeDesktop'),
                    icon: const Icon(AppIcons.verify, size: 15),
                    label: const Text('校验路径'),
                  ),
                  FilledButton.icon(
                    onPressed: desktopDraft.controller.text.trim().isEmpty
                        ? null
                        : () => _handleSave('claudeDesktop', {
                              'app': 'claudeDesktop',
                              'mode': 'manual',
                              'kind': desktopDraft.kind,
                              'path': desktopDraft.controller.text.trim(),
                              if (desktopDraft.packageFamilyName.isNotEmpty)
                                'packageFamilyName': desktopDraft.packageFamilyName,
                              if (desktopDraft.aumid.isNotEmpty) 'aumid': desktopDraft.aumid,
                            }),
                    icon: const Icon(AppIcons.save, size: 15),
                    label: const Text('保存绑定'),
                  ),
                  TextButton.icon(
                    onPressed: () => _handleCopy('claudeDesktop', desktopDraft.controller.text),
                    icon: const Icon(AppIcons.copy, size: 14),
                    label: const Text('复制路径'),
                  ),
                  TextButton.icon(
                    onPressed: () => _handleResetAuto('claudeDesktop', 'claudeDesktop'),
                    icon: const Icon(AppIcons.reset, size: 15),
                    label: const Text('恢复自动'),
                  ),
                ],
              ),
              if (_feedback['claudeDesktop'] != null) ...[
                const SizedBox(height: 8),
                _FeedbackLine(feedback: _feedback['claudeDesktop']!),
              ],
            ],
          ),
        ),
      ],
    );
  }

  Widget _buildOptionalCapabilitiesCard(WorkbenchOptionalCapabilities? caps) {
    final hairline = DshSurfaces.of(context).card.hairline;
    final dshStatus = (caps?.dshAvailable == true)
        ? '已就绪'
        : (caps?.dshDiscovered == true)
        ? '已发现（未启用）'
        : '未安装 / 可选';

    return GlassSurface(
      key: const ValueKey('optional-capabilities-card'),
      tier: GlassTier.card,
      borderRadius: AppShape.radiusLg,
      child: Padding(
        padding: const EdgeInsets.symmetric(vertical: 4),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            _OptionalCapabilityRow(
              icon: AppIcons.terminal,
              title: sanitizePlainText(caps?.dshLabel, 'DSH / WorkBuddy'),
              subtitle: '可选桥接能力，不影响 Codex / Claude / Antigravity 独立使用',
              status: dshStatus,
              active: caps?.dshAvailable == true,
            ),
            Divider(height: 1, thickness: 0.5, indent: 64, endIndent: 16, color: hairline),
            _OptionalCapabilityRow(
              icon: AppIcons.logs,
              title: '本地用量统计 (Usage)',
              subtitle: '按需聚合本机助手历史会话记录',
              status: caps?.usageAvailable == true ? '已就绪' : '可选',
              active: caps?.usageAvailable == true,
            ),
            Divider(height: 1, thickness: 0.5, indent: 64, endIndent: 16, color: hairline),
            _OptionalCapabilityRow(
              icon: AppIcons.settings,
              title: 'RelayButler 管家',
              subtitle: '可选扩展模块，当前桌面工作台保持独立只读',
              status: caps?.butlerAvailable == true ? '已就绪' : '可选',
              active: caps?.butlerAvailable == true,
            ),
          ],
        ),
      ),
    );
  }
}

class _OptionalCapabilityRow extends StatelessWidget {
  const _OptionalCapabilityRow({
    required this.icon,
    required this.title,
    required this.subtitle,
    required this.status,
    required this.active,
  });

  final IconData icon;
  final String title;
  final String subtitle;
  final String status;
  final bool active;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final colors = DshColors.of(context);
    return Padding(
      padding: const EdgeInsets.fromLTRB(16, 12, 16, 12),
      child: Row(
        children: [
          AssistantIconTile(agent: null, size: 36, iconOverride: icon),
          const SizedBox(width: 12),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(title, style: theme.textTheme.bodyLarge?.copyWith(fontSize: 14.5, fontWeight: FontWeight.w500)),
                const SizedBox(height: 1),
                Text(
                  subtitle,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: theme.textTheme.bodySmall?.copyWith(color: colors.textTertiary, fontSize: 12),
                ),
              ],
            ),
          ),
          const SizedBox(width: 12),
          Text(
            status,
            style: theme.textTheme.bodySmall?.copyWith(
              color: active ? colors.success : colors.textTertiary,
              fontWeight: active ? FontWeight.w500 : FontWeight.w400,
            ),
          ),
        ],
      ),
    );
  }
}

/// Restrained primary/neutral inline badge adapted from upstream `_DesktopInUseBadge` in `agents_page.dart`.
class _CompactModeTag extends StatelessWidget {
  const _CompactModeTag({required this.label, required this.kind});

  final String label;
  final String kind; // 'manual' | 'auto' | 'invalid' | 'missing'

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final colors = DshColors.of(context);
    final dark = theme.brightness == Brightness.dark;

    final (Color bg, Color border, Color fg) = switch (kind) {
      'invalid' => (
        colors.danger.withValues(alpha: dark ? 0.18 : 0.10),
        colors.danger.withValues(alpha: dark ? 0.34 : 0.22),
        colors.danger,
      ),
      'manual' => (
        colors.success.withValues(alpha: dark ? 0.16 : 0.10),
        colors.success.withValues(alpha: dark ? 0.32 : 0.20),
        colors.success,
      ),
      'auto' => (
        scheme.primary.withValues(alpha: dark ? 0.18 : 0.10),
        scheme.primary.withValues(alpha: dark ? 0.32 : 0.18),
        scheme.primary,
      ),
      _ => (
        desktopWell(context),
        DshSurfaces.of(context).card.hairline,
        colors.textTertiary,
      ),
    };

    return DecoratedBox(
      decoration: ShapeDecoration(
        color: bg,
        shape: RoundedSuperellipseBorder(
          borderRadius: AppShape.radiusXs,
          side: BorderSide(color: border, width: 0.5),
        ),
      ),
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 2),
        child: Text(
          label,
          style: theme.textTheme.labelSmall?.copyWith(
            color: fg,
            fontWeight: FontWeight.w500,
            fontSize: 11,
            height: 1.2,
          ),
        ),
      ),
    );
  }
}

/// Compact desktop action pill adapted from upstream `_DesktopAgentPillButton` in `agents_page.dart`.
class _RowActionPill extends StatefulWidget {
  const _RowActionPill({
    super.key,
    required this.label,
    required this.primary,
    required this.onPressed,
  });

  final String label;
  final bool primary;
  final VoidCallback? onPressed;

  @override
  State<_RowActionPill> createState() => _RowActionPillState();
}

class _RowActionPillState extends State<_RowActionPill> {
  bool _hover = false;
  bool _down = false;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final dark = theme.brightness == Brightness.dark;
    final enabled = widget.onPressed != null;

    final Color fill;
    final Color border;
    final Color foreground;
    if (widget.primary) {
      fill = scheme.primary.withValues(
        alpha: _down
            ? (dark ? 0.30 : 0.20)
            : _hover
            ? (dark ? 0.24 : 0.15)
            : (dark ? 0.15 : 0.09),
      );
      border = scheme.primary.withValues(alpha: _hover ? (dark ? 0.42 : 0.28) : (dark ? 0.28 : 0.18));
      foreground = scheme.primary;
    } else {
      final base = desktopWell(context);
      fill = _down
          ? Color.alphaBlend(desktopHoverFill(context, pressed: true), base)
          : _hover
          ? Color.alphaBlend(desktopHoverFill(context), base)
          : base;
      border = DshSurfaces.of(context).card.hairline;
      foreground = scheme.onSurface;
    }

    return MouseRegion(
      cursor: enabled ? SystemMouseCursors.click : MouseCursor.defer,
      onEnter: (_) => setState(() => _hover = true),
      onExit: (_) => setState(() => _hover = _down = false),
      child: GestureDetector(
        behavior: HitTestBehavior.opaque,
        onTapDown: enabled ? (_) => setState(() => _down = true) : null,
        onTapCancel: () => setState(() => _down = false),
        onTap: enabled
            ? () {
                setState(() => _down = false);
                widget.onPressed!();
              }
            : null,
        child: AnimatedContainer(
          duration: AppMotion.of(context, AppMotion.quick),
          curve: AppMotion.std,
          constraints: const BoxConstraints(minHeight: 28),
          padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 4),
          decoration: ShapeDecoration(
            color: fill,
            shape: StadiumBorder(side: BorderSide(color: border, width: 0.5)),
          ),
          child: Center(
            widthFactor: 1,
            child: Text(
              widget.label,
              maxLines: 1,
              style: theme.textTheme.labelMedium?.copyWith(
                color: enabled ? foreground : DshColors.of(context).textDisabled,
                fontWeight: FontWeight.w500,
                fontSize: 12,
                height: 1.2,
              ),
            ),
          ),
        ),
      ),
    );
  }
}

class _SixStatusStrip extends StatelessWidget {
  const _SixStatusStrip({
    required this.record,
    required this.gatewayOnline,
    this.provider,
  });

  final AppBindingRecord record;
  final bool gatewayOnline;
  final WorkbenchProviderSummary? provider;

  @override
  Widget build(BuildContext context) {
    final badge = bindingStatusDisplay(record);
    final providerUnverified = !gatewayOnline ||
        (provider != null &&
            !_isHealthyStatusOnlyProbe(provider) &&
            (provider!.partial || provider!.status == 'degraded'));

    final discoveredLabel = record.discovered ? '已发现安装' : '未发现安装';
    final verifiedLabel = record.pathVerified
        ? '路径已验证'
        : (record.discovered ? '路径未验证' : '待核实');
    final runningLabel = record.processRunning ? '软件运行中' : '软件未运行';
    final bridgeLabel = record.bridgeConnected
        ? '桥接已连通'
        : (providerUnverified && record.bindingStatus != 'invalid' ? '桥接待核实' : '桥接未连接');
    final sessionsLabel = record.sessionsReadable
        ? '可读到会话'
        : (providerUnverified && record.bindingStatus != 'invalid' ? '会话待核实' : '无法读取会话');

    return Wrap(
      spacing: 6,
      runSpacing: 6,
      children: [
        _FlagPill(label: discoveredLabel, on: record.discovered),
        _FlagPill(label: verifiedLabel, on: record.pathVerified, warn: !record.pathVerified && record.discovered),
        _CompactModeTag(label: badge.label, kind: badge.kind),
        _FlagPill(label: runningLabel, on: record.processRunning),
        _FlagPill(
          label: bridgeLabel,
          on: record.bridgeConnected,
          warn: !record.bridgeConnected && providerUnverified && record.bindingStatus != 'invalid',
        ),
        _FlagPill(
          label: sessionsLabel,
          on: record.sessionsReadable,
          warn: !record.sessionsReadable && providerUnverified && record.bindingStatus != 'invalid',
        ),
      ],
    );
  }
}

class _FlagPill extends StatelessWidget {
  const _FlagPill({required this.label, required this.on, this.warn = false});

  final String label;
  final bool on;
  final bool warn;

  @override
  Widget build(BuildContext context) {
    final colors = DshColors.of(context);
    final bg = on
        ? colors.successContainer
        : warn
        ? colors.warningContainer
        : desktopWell(context);
    final fg = on
        ? colors.onSuccessContainer
        : warn
        ? colors.onWarningContainer
        : colors.textTertiary;
    final icon = on
        ? AppIcons.check
        : warn
        ? AppIcons.stale
        : AppIcons.minus;
    return DecoratedBox(
      decoration: BoxDecoration(color: bg, borderRadius: BorderRadius.circular(999)),
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 9, vertical: 3.5),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            Icon(icon, size: 12, color: fg),
            const SizedBox(width: 4),
            Text(
              label,
              style: Theme.of(context).textTheme.labelSmall?.copyWith(color: fg, fontWeight: FontWeight.w500),
            ),
          ],
        ),
      ),
    );
  }
}

class _CandidateList extends StatelessWidget {
  const _CandidateList({
    required this.candidates,
    required this.selectedPath,
    required this.selectedFamily,
    required this.onSelect,
  });

  final List<AppCandidate> candidates;
  final String selectedPath;
  final String selectedFamily;
  final ValueChanged<AppCandidate> onSelect;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final colors = DshColors.of(context);
    final surfaces = DshSurfaces.of(context);
    if (candidates.isEmpty) {
      return DecoratedBox(
        decoration: BoxDecoration(
          color: surfaces.card.fill,
          borderRadius: AppShape.radiusSm,
          border: Border.all(color: surfaces.card.hairline, width: 0.5),
        ),
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
          child: Text(
            '未自动发现已安装候选。若安装在自定义目录，请在下方浏览文件或粘贴绝对路径后校验保存。',
            style: theme.textTheme.bodySmall?.copyWith(color: colors.textTertiary),
          ),
        ),
      );
    }

    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        for (final cand in candidates) ...[
          Builder(
            builder: (context) {
              final isSelected =
                  ((cand.packageFamilyName?.isNotEmpty ?? false) && selectedFamily == cand.packageFamilyName) ||
                  (selectedPath.isNotEmpty && cand.path == selectedPath);
              return Padding(
                padding: const EdgeInsets.only(bottom: 6),
                child: DesktopHover(
                  key: ValueKey('candidate-${cand.id}'),
                  onTap: () => onSelect(cand),
                  selected: isSelected,
                  borderRadius: AppShape.radiusSm,
                  rest: isSelected ? sessionSelectionColor(context) : surfaces.card.fill,
                  border: BorderSide(
                    color: isSelected
                        ? theme.colorScheme.primary.withValues(alpha: 0.45)
                        : surfaces.card.hairline,
                    width: isSelected ? 1.0 : 0.5,
                  ),
                  child: Padding(
                    padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
                    child: Row(
                      crossAxisAlignment: CrossAxisAlignment.center,
                      children: [
                        Expanded(
                          child: Column(
                            crossAxisAlignment: CrossAxisAlignment.start,
                            children: [
                              Wrap(
                                spacing: 6,
                                runSpacing: 4,
                                crossAxisAlignment: WrapCrossAlignment.center,
                                children: [
                                  Text(
                                    sanitizePlainText(cand.productName),
                                    style: theme.textTheme.bodyMedium?.copyWith(fontWeight: FontWeight.w600),
                                  ),
                                  if (cand.version != null) _MetaChip(label: 'v${cand.version}', mono: true),
                                  _MetaChip(label: cand.source),
                                  if (cand.running) const _MetaChip(label: '运行中', accent: true),
                                  Text(
                                    cand.verified
                                        ? (cand.verificationLabel ?? '已验证')
                                        : (cand.verificationError ?? '未验证'),
                                    style: theme.textTheme.labelSmall?.copyWith(
                                      color: cand.verified ? colors.success : colors.danger,
                                      fontWeight: FontWeight.w600,
                                    ),
                                  ),
                                ],
                              ),
                              const SizedBox(height: 4),
                              SelectableText(
                                '${sanitizePlainText(cand.path)}${cand.packageFamilyName != null ? ' · 包身份: ${cand.packageFamilyName}' : ''}',
                                style: AppType.mono(size: 11.5, color: colors.textTertiary),
                              ),
                            ],
                          ),
                        ),
                        const SizedBox(width: 10),
                        isSelected
                            ? FilledButton.tonal(onPressed: () => onSelect(cand), child: const Text('已选中'))
                            : OutlinedButton(onPressed: () => onSelect(cand), child: const Text('选择')),
                      ],
                    ),
                  ),
                ),
              );
            },
          ),
        ],
      ],
    );
  }
}

class _MetaChip extends StatelessWidget {
  const _MetaChip({required this.label, this.mono = false, this.accent = false});

  final String label;
  final bool mono;
  final bool accent;

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    final colors = DshColors.of(context);
    return DecoratedBox(
      decoration: BoxDecoration(
        color: accent ? colors.successContainer : desktopWell(context),
        borderRadius: BorderRadius.circular(999),
      ),
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 2),
        child: Text(
          label,
          style: mono
              ? AppType.mono(size: 10.5, color: accent ? colors.onSuccessContainer : scheme.onSurfaceVariant)
              : Theme.of(context).textTheme.labelSmall?.copyWith(
                  color: accent ? colors.onSuccessContainer : scheme.onSurfaceVariant,
                  fontSize: 10.5,
                ),
        ),
      ),
    );
  }
}

class _VerifyResultBox extends StatelessWidget {
  const _VerifyResultBox({required this.result});

  final AppVerifyResponse result;

  @override
  Widget build(BuildContext context) {
    final colors = DshColors.of(context);
    final ok = result.ok && result.verified;
    final bg = ok ? colors.successContainer : colors.dangerContainer;
    final fg = ok ? colors.onSuccessContainer : colors.onDangerContainer;
    return DecoratedBox(
      decoration: BoxDecoration(color: bg, borderRadius: AppShape.radiusSm),
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 9),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(
              '${ok ? '已通过可信校验' : '路径校验未通过'}${result.publisher != null ? ' · 发布者：${result.publisher}' : ''}${result.version != null ? ' · v${result.version}' : ''}',
              style: Theme.of(context).textTheme.labelMedium?.copyWith(color: fg),
            ),
            if ((result.resolvedPath ?? result.path)?.isNotEmpty == true) ...[
              const SizedBox(height: 3),
              SelectableText(
                '解析路径：${result.resolvedPath ?? result.path}',
                style: AppType.mono(size: 11.5, color: fg),
              ),
            ],
            if ((result.error ?? result.verificationError)?.isNotEmpty == true) ...[
              const SizedBox(height: 3),
              Text(
                sanitizePlainText(result.error ?? result.verificationError),
                style: Theme.of(context).textTheme.bodySmall?.copyWith(color: fg),
              ),
            ],
          ],
        ),
      ),
    );
  }
}

class _FeedbackLine extends StatelessWidget {
  const _FeedbackLine({required this.feedback});

  final _CardFeedback feedback;

  @override
  Widget build(BuildContext context) {
    final colors = DshColors.of(context);
    final color = switch (feedback.tone) {
      'ok' => colors.success,
      'err' => colors.danger,
      _ => colors.textTertiary,
    };
    return Text(
      feedback.text,
      style: Theme.of(context).textTheme.bodySmall?.copyWith(color: color, fontWeight: FontWeight.w500),
    );
  }
}

class _InlineAlert extends StatelessWidget {
  const _InlineAlert({required this.tone, required this.title, required this.body});

  final String tone; // 'err' | 'warn'
  final String title;
  final String body;

  @override
  Widget build(BuildContext context) {
    final colors = DshColors.of(context);
    final isErr = tone == 'err';
    final bg = isErr ? colors.dangerContainer : colors.warningContainer;
    final fg = isErr ? colors.onDangerContainer : colors.onWarningContainer;
    return DecoratedBox(
      decoration: BoxDecoration(color: bg, borderRadius: AppShape.radiusSm),
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Icon(AppIcons.stale, size: 16, color: fg),
            const SizedBox(width: 8),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(title, style: Theme.of(context).textTheme.labelMedium?.copyWith(color: fg)),
                  const SizedBox(height: 2),
                  Text(body, style: Theme.of(context).textTheme.bodySmall?.copyWith(color: fg)),
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }
}

class _AuthorizedProjectsRow extends StatelessWidget {
  const _AuthorizedProjectsRow({required this.title, required this.projects});

  final String title;
  final List<ClaudeAuthorizedProject> projects;

  @override
  Widget build(BuildContext context) {
    final colors = DshColors.of(context);
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text('$title (${projects.length})：', style: Theme.of(context).textTheme.labelSmall?.copyWith(color: colors.textTertiary)),
        const SizedBox(height: 5),
        Wrap(
          spacing: 6,
          runSpacing: 6,
          children: [
            for (final p in projects) _MetaChip(label: p.displayLabel, mono: true),
          ],
        ),
      ],
    );
  }
}
