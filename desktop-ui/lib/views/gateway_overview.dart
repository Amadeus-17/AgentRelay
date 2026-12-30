import 'package:flutter/material.dart';
import '../desktop/desktop_layout_state.dart';
import '../models/workbench_models.dart';
import '../state/workbench_controller.dart';
import '../state/workbench_semantics.dart';
import '../theme/theme.dart';
import 'brand_mark.dart';
import 'pair_phone_dialog.dart';

/// Describes which routes are permitted by the PC network policy, explicitly
/// distinguishing "auto" preference when only a subset of routes is enabled
/// (e.g. "自动 · 仅自建中继已启用").
String describeAllowedRoutes(Map<String, dynamic>? networkConfig) {
  if (networkConfig == null) return '待核实';
  final lan = networkConfig['lanEnabled'] == true;
  final ts = networkConfig['tailscaleEnabled'] == true;
  final relay = networkConfig['relayEnabled'] == true;
  final enabled = <String>[
    if (lan) '局域网直连',
    if (ts) 'Tailscale',
    if (relay) '自建中继',
  ];
  if (enabled.isEmpty) return '仅本机访问 · 未启用手机入口';
  final pref = networkConfig['preferred']?.toString() ?? 'auto';
  final prefLabel = switch (pref) {
    'lan' => '局域网优先',
    'tailscale' => 'Tailscale 优先',
    'relay' => '自建中继优先',
    _ => '自动',
  };
  if (enabled.length == 1) {
    return '$prefLabel · 仅${enabled.single}已启用';
  }
  return '$prefLabel · ${enabled.join(' / ')}';
}

/// Summarizes whether at least one enabled phone entry is currently ready.
({String label, bool? good}) describeEntryReadiness(
  WorkbenchGatewayInfo gw,
  Map<String, dynamic>? networkConfig, {
  required bool online,
}) {
  if (!online) return (label: '待核实', good: null);
  final lanEnabled = networkConfig == null ? true : networkConfig['lanEnabled'] == true;
  final tsEnabled = networkConfig == null ? true : networkConfig['tailscaleEnabled'] == true;
  final relayEnabled = networkConfig == null ? false : networkConfig['relayEnabled'] == true;
  if (!lanEnabled && !tsEnabled && !relayEnabled) {
    return (label: '已关闭（仅本机访问）', good: null);
  }
  final readyList = <String>[
    if (lanEnabled && gw.lanUrls.isNotEmpty) '局域网直连',
    if (tsEnabled && gw.tailscaleUrls.isNotEmpty) 'Tailscale',
    if (relayEnabled && gw.relayReady) '自建中继',
  ];
  if (readyList.isNotEmpty) {
    return (label: '已就绪 · ${readyList.join(' / ')}', good: true);
  }
  return (label: '未就绪', good: false);
}

/// Summarizes the live transport route(s) currently used by connected mobile devices.
({String label, bool? good}) describeActiveMobileRoutes(
  List<WorkbenchDeviceSummary> devices, {
  required bool online,
}) {
  if (!online) return (label: '待核实', good: null);
  final active = devices
      .where((d) => d.connectionKnown && d.connected && d.platform != '浏览器')
      .toList();
  if (active.isEmpty) {
    return (label: '暂无在线手机', good: null);
  }
  final labels = <String>[];
  for (final d in active) {
    final route = d.routeLabel.trim();
    final text = route.isNotEmpty ? route : '已连接';
    if (!labels.contains(text)) labels.add(text);
  }
  return (label: '经由 ${labels.join(' / ')}', good: true);
}

/// Extracts three strictly separate timing measurements (connect latency,
/// multi-step full verification total duration, and actual mobile message receipt time).
/// Any unmeasured metric stays null and must be displayed blank / "—".
({num? connectMs, num? verifyTotalMs, int? verifiedAt, String? mobileReceiptAt})
    extractRelayTimingSummary(
  List<Map<String, dynamic>> relayNodes,
  String? lastMobileReceiptAt,
) {
  num? connectMs;
  num? verifyTotalMs;
  int? verifiedAt;

  for (final node in relayNodes) {
    if (node['enabled'] != false && node['connected'] == true) {
      final cm = node['lastConnectMs'];
      if (cm is num && cm.isFinite && cm >= 0) {
        connectMs = cm;
        break;
      }
    }
  }
  if (connectMs == null) {
    for (final node in relayNodes) {
      final cm = node['lastConnectMs'];
      if (cm is num && cm.isFinite && cm >= 0) {
        connectMs = cm;
        break;
      }
    }
  }

  for (final node in relayNodes) {
    final at = node['lastVerifiedAt'];
    final ms = node['lastVerifyRttMs'];
    if (at is int && at > 0 && ms is num && ms.isFinite && ms >= 0) {
      if (verifiedAt == null || at > verifiedAt) {
        verifiedAt = at;
        verifyTotalMs = ms;
      }
    }
  }

  final receipt = lastMobileReceiptAt?.trim();
  return (
    connectMs: connectMs,
    verifyTotalMs: verifyTotalMs,
    verifiedAt: verifiedAt,
    mobileReceiptAt: (receipt != null && receipt.isNotEmpty) ? receipt : null,
  );
}

String formatDurationMsOrDash(num? ms) {
  if (ms == null || !ms.isFinite || ms < 0) return '—';
  return '${ms.toStringAsFixed(ms % 1 == 0 ? 0 : 1)} ms';
}

/// A separate navigation tree. No session list, not even offstage.
class GatewayNav extends StatelessWidget {
  final WorkbenchController controller;
  const GatewayNav({super.key, required this.controller});
  static const links = [
    (DesktopSection.gateway, Icons.dashboard_outlined, '网关概览'),
    (DesktopSection.devices, Icons.devices_rounded, '设备管理'),
    (DesktopSection.network, Icons.hub_outlined, '网络与连接'),
    (DesktopSection.apps, Icons.grid_view_rounded, '应用与路径'),
    (DesktopSection.monitor, Icons.monitor_heart_outlined, '运行监控'),
    (DesktopSection.storage, Icons.storage_outlined, '存储与日志'),
    (DesktopSection.settings, Icons.settings_outlined, '系统设置'),
    (DesktopSection.tasks, Icons.forum_outlined, '任务工作台'),
  ];
  @override
  Widget build(BuildContext context) {
    final t = Theme.of(context);
    return LayoutBuilder(builder: (context, box) {
      final label = box.maxWidth >= 155;
      Widget item((DesktopSection, IconData, String) entry) {
        final active = controller.section == entry.$1;
        final dest = entry.$1;
        final color =
            active ? t.colorScheme.primary : t.colorScheme.onSurfaceVariant;
        return Tooltip(
            message: entry.$3,
            excludeFromSemantics: true,
            child: Semantics(
                button: true,
                selected: active,
                label: entry.$3,
                excludeSemantics: true,
                onTap: () => controller.setSection(dest),
                child: Material(
                    color: active
                        ? color.withValues(alpha: .13)
                        : Colors.transparent,
                    borderRadius: BorderRadius.circular(12),
                    child: InkWell(
                        key: ValueKey('nav-section-${dest.name}'),
                        onTap: () => controller.setSection(dest),
                        borderRadius: BorderRadius.circular(12),
                        child: SizedBox(
                            height: 44,
                            child: Row(
                                mainAxisAlignment: label
                                    ? MainAxisAlignment.start
                                    : MainAxisAlignment.center,
                                children: [
                                  if (label) const SizedBox(width: 14),
                                  Icon(entry.$2, color: color, size: 19),
                                  if (label) ...[
                                    const SizedBox(width: 11),
                                    Expanded(
                                        child: Text(entry.$3,
                                            maxLines: 1,
                                            overflow: TextOverflow.ellipsis,
                                            style: t.textTheme.bodyMedium
                                                ?.copyWith(
                                                    color: color,
                                                    fontWeight: active
                                                        ? FontWeight.w700
                                                        : FontWeight.w500))),
                                    if (dest == DesktopSection.devices &&
                                        controller.gatewayOnline &&
                                        controller.onlineDevicesCount > 0)
                                      Padding(
                                          padding:
                                              const EdgeInsets.only(right: 12),
                                          child: Text(
                                              '${controller.onlineDevicesCount}',
                                              style: t.textTheme.bodySmall)),
                                    if (dest == DesktopSection.tasks &&
                                        box.maxWidth > 175)
                                      const Padding(
                                          padding: EdgeInsets.only(right: 10),
                                          child: Icon(
                                              Icons.chevron_right_rounded,
                                              size: 16))
                                  ],
                                ]))))));
      }

      return DecoratedBox(
          decoration: BoxDecoration(
              border: Border(
                  right: BorderSide(
                      color: DshSurfaces.of(context).chrome.hairline))),
          child: Column(children: [
            Expanded(
                child: ListView(
                    padding: const EdgeInsets.fromLTRB(10, 12, 10, 0),
                    children: [
                  for (final entry in links.take(7)) ...[
                    if (entry.$1 == DesktopSection.monitor)
                      const Divider(height: 24),
                    item(entry),
                    const SizedBox(height: 3)
                  ]
                ])),
            const Divider(indent: 16, endIndent: 16, height: 12),
            Padding(
                padding: const EdgeInsets.fromLTRB(10, 2, 10, 14),
                child: item(links.last))
          ]));
    });
  }
}

class GatewayPage extends StatelessWidget {
  const GatewayPage(
      {super.key,
      required this.title,
      required this.children,
      this.action,
      this.subtitle});
  final String title;
  final String? subtitle;
  final List<Widget> children;
  final Widget? action;
  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return LayoutBuilder(builder: (context, box) {
      final pad = box.maxWidth < 650
          ? 16.0
          : box.maxWidth > 1120
              ? 38.0
              : 26.0;
      return SingleChildScrollView(
          key: PageStorageKey('gateway-$title'),
          padding: EdgeInsets.fromLTRB(pad, pad * .8, pad, 36),
          child: Center(
              child: ConstrainedBox(
                  constraints: const BoxConstraints(maxWidth: 1220),
                  child: Column(
                      crossAxisAlignment: CrossAxisAlignment.stretch,
                      children: [
                        Row(children: [
                          Expanded(
                              child: Text(title,
                                  style: theme.textTheme.headlineLarge
                                      ?.copyWith(fontWeight: FontWeight.w700))),
                          if (action != null) action!
                        ]),
                        if (subtitle != null) ...[
                          const SizedBox(height: 5),
                          Text(subtitle!,
                              style: theme.textTheme.bodyMedium?.copyWith(
                                  color: DshColors.of(context).textTertiary))
                        ],
                        const SizedBox(height: 22),
                        ...children
                      ]))));
    });
  }
}

class GatewayPanel extends StatelessWidget {
  const GatewayPanel(
      {super.key,
      required this.title,
      required this.children,
      this.onTap,
      this.link});
  final String title;
  final String? link;
  final VoidCallback? onTap;
  final List<Widget> children;
  @override
  Widget build(BuildContext context) => GlassSurface(
      borderRadius: AppShape.radiusXl,
      padding: const EdgeInsets.fromLTRB(20, 14, 20, 14),
      child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
        Row(children: [
          Expanded(
              child: Text(title,
                  style: Theme.of(context)
                      .textTheme
                      .titleMedium
                      ?.copyWith(fontWeight: FontWeight.w700))),
          if (onTap != null)
            TextButton(onPressed: onTap, child: Text(link ?? '管理'))
          else
            const SizedBox(height: 38)
        ]),
        const Divider(height: 14),
        ...children
      ]));
}

class StatusLine extends StatelessWidget {
  final Widget icon;
  final String title, status;
  final String? subtitle;
  final bool? good;
  const StatusLine(
      {super.key,
      required this.icon,
      required this.title,
      required this.status,
      this.subtitle,
      this.good});
  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context), c = DshColors.of(context);
    final color = good == null
        ? c.textTertiary
        : good!
            ? c.success
            : c.warning;
    return Padding(
        padding: const EdgeInsets.symmetric(vertical: 10),
        child: Row(children: [
          SizedBox(
              width: 28,
              child: Align(
                  alignment: Alignment.centerLeft,
                  child: IconTheme(
                      data: IconThemeData(size: 19, color: c.textTertiary),
                      child: icon))),
          Expanded(
              flex: 3,
              child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(title,
                        maxLines: 2,
                        overflow: TextOverflow.ellipsis,
                        style: theme.textTheme.bodyMedium
                            ?.copyWith(fontWeight: FontWeight.w600)),
                    if (subtitle != null)
                      Padding(
                          padding: const EdgeInsets.only(top: 3),
                          child: Text(subtitle!,
                              style: theme.textTheme.bodySmall
                                  ?.copyWith(color: c.textTertiary)))
                  ])),
          const SizedBox(width: 10),
          StatusDot(color: color, size: 7),
          const SizedBox(width: 7),
          Flexible(
              flex: 2,
              child: Text(status,
                  style: theme.textTheme.bodySmall
                      ?.copyWith(color: color, fontWeight: FontWeight.w600))),
        ]));
  }
}

class GatewayOverview extends StatelessWidget {
  final WorkbenchController controller;
  const GatewayOverview({super.key, required this.controller});
  @override
  Widget build(BuildContext context) {
    final c = controller;
    final snap = c.snapshot,
        gw = snap?.gateway ?? WorkbenchGatewayInfo.fromJson({'online': false}),
        theme = Theme.of(context),
        colors = DshColors.of(context);
    final online = c.gatewayOnline && gw.online == true;
    final checking = snap == null && c.gatewayOnline && c.gatewayError == null;
    final devices = [...?snap?.devices]
      ..sort((a, b) => (b.connected ? 1 : 0) - (a.connected ? 1 : 0));
    final providers = snap?.providers ?? const <WorkbenchProviderSummary>[];
    bool healthy(WorkbenchProviderSummary p) =>
        p.status == 'ready' || p.status == 'online';
    final ok = providers.where(healthy).length;
    final hasProviderIssue = providers.any((p) => p.status == 'error') ||
        (providers.isNotEmpty &&
            ok == 0 &&
            providers.any((p) => p.status == 'offline'));
    final connected =
        devices.where((e) => e.connectionKnown && e.connected).length;
    final version = gw.version ?? c.hostInfo.hostVersion;
    final health = checking
        ? colors.textTertiary
        : online
            ? colors.success
            : colors.warning;
    final enabled = online &&
        gw.phoneLanReady &&
        gw.passwordConfigured &&
        !c.hostInfo.previewMode &&
        c.bridge.mode == 'webview2';
    String display(WorkbenchDeviceSummary dev) {
      final key = 'ar_device_label_v1_${dev.deviceKey ?? dev.id}';
      final alias = c.bridge.readLocalSetting(key).trim();
      return alias.isNotEmpty ? alias : sanitizePlainText(dev.name, '移动设备');
    }

    Widget metric(String title, String value, IconData icon, Color color) =>
        Row(children: [
          Container(
              padding: const EdgeInsets.all(10),
              decoration: BoxDecoration(
                  color: color.withValues(alpha: .11),
                  borderRadius: BorderRadius.circular(14)),
              child: Icon(icon, size: 22, color: color)),
          const SizedBox(width: 12),
          Expanded(
              child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                Text(title,
                    style: theme.textTheme.bodySmall
                        ?.copyWith(color: colors.textTertiary)),
                Text(value,
                    style: theme.textTheme.titleLarge
                        ?.copyWith(fontWeight: FontWeight.w700))
              ]))
        ]);
    Widget columns(Widget a, Widget b) => LayoutBuilder(
        builder: (_, box) => box.maxWidth < 690
            ? Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [a, const SizedBox(height: 16), b])
            : Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
                Expanded(flex: 11, child: a),
                const SizedBox(width: 18),
                Expanded(flex: 10, child: b)
              ]));
    Widget route(String name, bool ready, bool disabled, IconData icon) =>
        StatusLine(
            icon: Icon(icon),
            title: name,
            status: !online
                ? '待核实'
                : disabled
                    ? '已关闭'
                    : ready
                        ? '已就绪'
                        : '未就绪',
            good: online && !disabled ? ready : null);
    return GatewayPage(
        title: '网关概览',
        subtitle: [
          sanitizePlainText(gw.hostname, '本机'),
          if (version != null && version.isNotEmpty) 'v$version',
          if (online && gw.startedAt != null)
            '启动于 ${formatExactDateTime(gw.startedAt)}',
          if (c.hostInfo.previewMode) '隔离预览'
        ].join('   ·   '),
        action: FilledButton.icon(
            key: const ValueKey('overview-pair'),
            onPressed: enabled
                ? () => pairPhone(context, c)
                : () => c.setSection(DesktopSection.devices),
            icon: Icon(
                enabled ? Icons.qr_code_2_rounded : Icons.devices_rounded,
                size: 18),
            label: Text(enabled ? '配对手机' : '管理设备')),
        children: [
          GlassSurface(
              borderRadius: AppShape.radiusXl,
              padding: const EdgeInsets.symmetric(horizontal: 22, vertical: 22),
              child: LayoutBuilder(builder: (context, box) {
                final list = [
                  metric(
                      '本机网关',
                      checking
                          ? '检查中'
                          : online
                              ? '运行中'
                              : '未连接',
                      Icons.dns_outlined,
                      health),
                  metric(
                      '设备在线',
                      online ? '$connected / ${devices.length}' : '—',
                      Icons.devices_rounded,
                      theme.colorScheme.primary),
                  metric(
                      '应用就绪',
                      online && providers.isNotEmpty
                          ? '$ok / ${providers.length}'
                          : '—',
                      Icons.grid_view_rounded,
                      theme.colorScheme.tertiary),
                ];
                return Wrap(runSpacing: 16, children: [
                  for (final w in list)
                    SizedBox(
                        width: box.maxWidth /
                            (box.maxWidth >= 510
                                ? 3
                                : box.maxWidth >= 330
                                    ? 2
                                    : 1),
                        child: w)
                ]);
              })),
          if (!checking &&
              (!online ||
                  !gw.phoneLanReady ||
                  !gw.passwordConfigured ||
                  hasProviderIssue)) ...[
            const SizedBox(height: 14),
            Material(
                key: const ValueKey('overview-warning-banner'),
                color: colors.warningContainer,
                borderRadius: BorderRadius.circular(16),
                child: Padding(
                    padding:
                        const EdgeInsets.symmetric(horizontal: 16, vertical: 8),
                    child: Row(children: [
                      Icon(Icons.info_outline,
                          size: 18, color: colors.onWarningContainer),
                      const SizedBox(width: 10),
                      Expanded(
                          child: Text(
                              !online
                                  ? '本机网关暂时无法连接，设备状态待核实。'
                                  : !gw.passwordConfigured
                                      ? '首次配对前请设置访问密码。'
                                      : !gw.phoneLanReady
                                          ? '尚无可用手机入口，检查网络连接。'
                                          : '部分应用尚未就绪，请查看应用状态。',
                              style: theme.textTheme.bodyMedium?.copyWith(
                                  color: colors.onWarningContainer))),
                      TextButton(
                          onPressed: () =>
                              c.setSection(!online || !gw.passwordConfigured
                                  ? DesktopSection.devices
                                  : !gw.phoneLanReady
                                      ? DesktopSection.network
                                      : DesktopSection.apps),
                          child: const Text('查看详情'))
                    ]))),
          ],
          const SizedBox(height: 18),
          columns(
              Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
                GatewayPanel(
                    title: '已授权设备',
                    link: '全部设备',
                    onTap: () => c.setSection(DesktopSection.devices),
                    children: [
                      if (devices.isEmpty)
                        Padding(
                            padding: const EdgeInsets.symmetric(vertical: 18),
                            child: Text(
                                !online ? '正在等待设备状态' : '还没有设备，点击右上角配对手机。')),
                      for (final d in devices.take(4))
                        StatusLine(
                            icon: Icon(d.platform == '浏览器'
                                ? Icons.language
                                : Icons.phone_android),
                            title: display(d),
                            subtitle: !online || !d.connectionKnown
                                ? '状态待核实'
                                : d.connected
                                    ? (d.routeLabel.isEmpty
                                        ? '连接已建立'
                                        : d.routeLabel)
                                    : d.lastSeenAt == null
                                        ? '暂无活动记录'
                                        : '最近活动 ${formatRelativeTime(d.lastSeenAt)}',
                            status: d.access == 'paused'
                                ? '已暂停'
                                : !online || !d.connectionKnown
                                    ? '未知'
                                    : d.connected
                                        ? '在线'
                                        : '离线',
                            good: online && d.connected && d.connectionKnown
                                ? true
                                : null)
                    ]),
                const SizedBox(height: 16),
                GatewayPanel(
                    title: '网络入口',
                    link: '配置连接',
                    onTap: () => c.setSection(DesktopSection.network),
                    children: [
                      Builder(builder: (context) {
                        final allowedText =
                            describeAllowedRoutes(c.networkConfig);
                        final readiness = describeEntryReadiness(
                            gw, c.networkConfig,
                            online: online);
                        final mobileRoute = describeActiveMobileRoutes(
                            devices,
                            online: online);
                        return Column(
                          crossAxisAlignment: CrossAxisAlignment.stretch,
                          children: [
                            StatusLine(
                              key: const ValueKey('overview-allowed-routes'),
                              icon: const Icon(Icons.alt_route_rounded),
                              title: '允许的线路',
                              status: allowedText,
                              good: online && c.networkConfig != null
                                  ? null
                                  : null,
                            ),
                            StatusLine(
                              key: const ValueKey('overview-entry-readiness'),
                              icon: const Icon(Icons.verified_outlined),
                              title: '入口是否就绪',
                              status: readiness.label,
                              good: readiness.good,
                            ),
                            StatusLine(
                              key: const ValueKey(
                                  'overview-active-mobile-route'),
                              icon: const Icon(Icons.smartphone_rounded),
                              title: '手机正在使用的线路',
                              status: mobileRoute.label,
                              good: mobileRoute.good,
                            ),
                            const Divider(height: 12),
                          ],
                        );
                      }),
                      route(
                          '局域网直连',
                          gw.lanUrls.isNotEmpty,
                          c.networkConfig?['lanEnabled'] == false,
                          Icons.lan_outlined),
                      route(
                          'Tailscale',
                          gw.tailscaleUrls.isNotEmpty,
                          c.networkConfig?['tailscaleEnabled'] == false,
                          Icons.hub_outlined),
                      route(
                          '自建中继',
                          gw.relayReady,
                          c.networkConfig?['relayEnabled'] != true,
                          Icons.cloud_sync_outlined),
                    ]),
              ]),
              Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
                GatewayPanel(
                    title: '应用状态',
                    link: '应用与路径',
                    onTap: () => c.setSection(DesktopSection.apps),
                    children: [
                      for (final a in WorkbenchAgent.values)
                        Builder(builder: (context) {
                          final p =
                              providers.where((p) => p.agent == a).firstOrNull;
                          final status = !online || p == null
                              ? '待核实'
                              : healthy(p)
                                  ? '已就绪'
                                  : (p.status == 'starting' &&
                                          p.statusLabel == '已配置，连接待核实')
                                      ? '已配置 · 按需连接'
                                      : p.statusLabel;
                          final bool? good = !online || p == null
                              ? null
                              : healthy(p)
                                  ? true
                                  : (p.status == 'starting' ||
                                          p.status == 'restarting' ||
                                          p.status == 'unconfigured')
                                      ? null
                                      : (p.status == 'offline' ||
                                              p.status == 'error')
                                          ? false
                                          : null;
                          return StatusLine(
                              key: ValueKey('overview-provider-${a.name}'),
                              icon: AssistantMiniIcon(agent: a, size: 20),
                              title: a.label,
                              status: status,
                              good: good);
                        })
                    ]),
                const SizedBox(height: 16),
                GatewayPanel(
                    title: '运行与维护',
                    link: '查看监控',
                    onTap: () => c.setSection(DesktopSection.monitor),
                    children: [
                      StatusLine(
                          icon: const Icon(Icons.verified_user_outlined),
                          title: '访问密码',
                          status: !online
                              ? '待核实'
                              : gw.passwordConfigured
                                  ? '已配置'
                                  : '未配置',
                          good: online ? gw.passwordConfigured : null),
                      StatusLine(
                          icon: const Icon(Icons.swap_vert_rounded),
                          title: '活跃连接',
                          status: online && gw.connections != null
                              ? '${gw.connections!.total} 条'
                              : '—'),
                      Builder(builder: (context) {
                        final timing = extractRelayTimingSummary(
                          c.relayNodes,
                          gw.lastMobileReceiptAt,
                        );
                        return Column(
                          crossAxisAlignment: CrossAxisAlignment.stretch,
                          children: [
                            const Divider(height: 12),
                            StatusLine(
                              key: const ValueKey('overview-timing-connect'),
                              icon: const Icon(Icons.bolt_outlined),
                              title: '控制建连耗时',
                              subtitle: '电脑到中继节点的控制通道建连',
                              status: online
                                  ? formatDurationMsOrDash(timing.connectMs)
                                  : '—',
                            ),
                            StatusLine(
                              key: const ValueKey('overview-timing-verify'),
                              icon: const Icon(Icons.fact_check_outlined),
                              title: '完整验证总耗时',
                              subtitle: '包含外层 TLS、内层网关与吊销校验',
                              status: online
                                  ? formatDurationMsOrDash(timing.verifyTotalMs)
                                  : '—',
                            ),
                            StatusLine(
                              key: const ValueKey('overview-timing-receipt'),
                              icon: const Icon(Icons.mark_chat_read_outlined),
                              title: '最近消息回执',
                              subtitle: '手机实际业务写操作确认时间',
                              status: online && timing.mobileReceiptAt != null
                                  ? formatExactDateTime(timing.mobileReceiptAt)
                                  : '—',
                            ),
                          ],
                        );
                      }),
                    ]),
              ]))
        ]);
  }
}
