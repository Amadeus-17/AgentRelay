// Adapted from https://github.com/ccch1mneyyy/dsh-Go (commit 8d197d8a9f0f77bdcaf953cc5c05e514425a1032)
// Source: app/lib/desktop/ui/devices_page.dart (GNU AGPL-3.0 in desktop-ui/LICENSE).
// Modified 2026-12-29 (Round 2) for AgentRelay Desktop UI:
// - Pixel-faithful to `DSH-Go-20-devices-1280-light.png`: 28px headline, host chip + middot + address line,
//   spacious 2-column frosted glass cards (left = 本机网关与配对入口, right = 已连接的设备 + action pills),
//   followed by grouped lower cards for 外观与主题, 诊断与日志, and 开源许可与源码归属（AGPL-3.0）.
// - Security boundary preserved: NEVER auto-displays pairing codes, QR secrets, or tokens.

import 'package:flutter/material.dart';

import '../desktop/desktop_bits.dart';
import '../desktop/desktop_layout_state.dart';
import '../models/workbench_models.dart';
import '../state/workbench_controller.dart';
import '../state/workbench_semantics.dart';
import '../theme/theme.dart';
import 'brand_mark.dart';
import 'event_storage_card.dart';
import 'device_access_list.dart';

const String kUpstreamDshGoUrl =
    'https://github.com/ccch1mneyyy/dsh-Go/tree/8d197d8a9f0f77bdcaf953cc5c05e514425a1032';
const String kAgentRelayRepoUrl = 'https://github.com/QianLei31/AgentRelay';

class DevicesSettingsPage extends StatelessWidget {
  const DevicesSettingsPage({super.key, required this.controller});

  static const maxWidth = 1080.0;
  static const leftPaneWidth = 346.0;

  final WorkbenchController controller;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final colors = DshColors.of(context);
    final hairline = DshSurfaces.of(context).card.hairline;
    final gw = controller.snapshot?.gateway;
    final devices =
        controller.snapshot?.devices ?? const <WorkbenchDeviceSummary>[];
    final logs = controller.logs;

    final hostName = sanitizePlainText(gw?.hostname, 'WORKSTATION');
    final port = gw?.port ?? controller.hostInfo.gatewayPort ?? 4545;
    final addressText = '本机网关  ·  127.0.0.1:$port';

    final section = controller.section;
    if (section != DesktopSection.devices) {
      final name = switch (section) {
        DesktopSection.storage => '存储与日志',
        DesktopSection.monitor => '运行监控',
        _ => '系统设置',
      };
      return ListView(
          key: ValueKey('settings-${section.name}'),
          padding: const EdgeInsets.all(24),
          children: [
            Center(
                child: ConstrainedBox(
                    constraints: const BoxConstraints(maxWidth: maxWidth),
                    child: Column(
                        crossAxisAlignment: CrossAxisAlignment.stretch,
                        children: [
                          Text(name, style: theme.textTheme.headlineLarge),
                          const SizedBox(height: 24),
                          if (section == DesktopSection.storage) ...[
                            const _SectionEyebrow('事件记录'),
                            const SizedBox(height: 10),
                            EventStorageCard(bridge: controller.bridge),
                            const SizedBox(height: 16),
                            Align(
                                alignment: Alignment.centerLeft,
                                child: TextButton.icon(
                                    onPressed: controller.openLogsFolder,
                                    icon: const Icon(Icons.folder_open_rounded),
                                    label: const Text('打开网关日志目录'))),
                          ] else if (section == DesktopSection.monitor) ...[
                            _GatewayLogsCard(
                                controller: controller, logs: logs),
                          ] else ...[
                            const _SectionEyebrow('外观与主题'),
                            const SizedBox(height: 10),
                            _AppearanceCard(controller: controller),
                            const SizedBox(height: 22),
                            const _SectionEyebrow('开源许可与源码归属'),
                            const SizedBox(height: 10),
                            _OpenSourceAttributionCard(controller: controller),
                          ]
                        ])))
          ]);
    }

    return LayoutBuilder(
      builder: (context, box) {
        final sideBySide = box.maxWidth >= 740;
        final hPad =
            ((box.maxWidth - maxWidth) / 2).clamp(24.0, double.infinity);

        final gatewayCard = _GatewayEntryPane(
            controller: controller, gateway: gw, devicesCount: devices.length);
        final devicesColumn =
            DeviceAccessList(controller: controller, devices: devices);

        return SingleChildScrollView(
          key: const ValueKey('devices-settings-panel'),
          padding: EdgeInsets.symmetric(horizontal: hPad, vertical: 26),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Semantics(
                  header: true,
                  child: Text('设备管理', style: theme.textTheme.headlineLarge)),
              const SizedBox(height: 8),
              // Upstream-style host badge + middot + host:port line (matching DSH-Go-20-devices-1280-light.png).
              Wrap(
                spacing: 8,
                runSpacing: 6,
                crossAxisAlignment: WrapCrossAlignment.center,
                children: [
                  DecoratedBox(
                    decoration: BoxDecoration(
                      color: DshSurfaces.of(context).card.fill,
                      borderRadius: AppShape.radiusSm,
                      border: Border.all(color: hairline, width: 0.5),
                    ),
                    child: Padding(
                      padding: const EdgeInsets.symmetric(
                          horizontal: 10, vertical: 4),
                      child: Row(
                        mainAxisSize: MainAxisSize.min,
                        children: [
                          StatusDot(
                              color: controller.gatewayOnline
                                  ? colors.success
                                  : colors.danger,
                              size: 7),
                          const SizedBox(width: 7),
                          Text(
                            hostName,
                            style: theme.textTheme.bodyMedium
                                ?.copyWith(fontWeight: FontWeight.w500),
                          ),
                        ],
                      ),
                    ),
                  ),
                  Text(
                    '·  $addressText',
                    style: AppType.tabular(theme.textTheme.bodyMedium!
                        .copyWith(color: colors.textTertiary)),
                  ),
                ],
              ),
              if (controller.gatewayActionNotice != null) ...[
                const SizedBox(height: 16),
                DecoratedBox(
                  decoration: BoxDecoration(
                    color: theme.colorScheme.primaryContainer
                        .withValues(alpha: 0.7),
                    borderRadius: AppShape.radiusSm,
                  ),
                  child: Padding(
                    padding: const EdgeInsets.symmetric(
                        horizontal: 14, vertical: 10),
                    child: Text(
                      controller.gatewayActionNotice!,
                      style: theme.textTheme.bodySmall?.copyWith(
                          color: theme.colorScheme.onPrimaryContainer),
                    ),
                  ),
                ),
              ],
              const SizedBox(height: 24),
              if (sideBySide)
                Row(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Expanded(child: devicesColumn),
                    SizedBox(width: box.maxWidth >= 860 ? 22 : 16),
                    SizedBox(width: leftPaneWidth, child: gatewayCard),
                  ],
                )
              else ...[
                devicesColumn,
                const SizedBox(height: 20),
                gatewayCard,
              ],
            ],
          ),
        );
      },
    );
  }
}

class _SectionEyebrow extends StatelessWidget {
  const _SectionEyebrow(this.text);

  final String text;

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.only(left: 4),
      child: Text(
        text,
        style: Theme.of(context).textTheme.labelMedium?.copyWith(
              fontWeight: FontWeight.w500,
              color: DshColors.of(context).textTertiary,
            ),
      ),
    );
  }
}

/// Gateway controls sit alongside the paired devices on wider screens.
class _GatewayEntryPane extends StatelessWidget {
  const _GatewayEntryPane({
    required this.controller,
    required this.gateway,
    required this.devicesCount,
  });

  final WorkbenchController controller;
  final WorkbenchGatewayInfo? gateway;
  final int devicesCount;

  Future<void> _confirmStop(BuildContext context) async {
    final startedAt = gateway?.startedAt;
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (context) => AlertDialog(
        title: const Text('停止本机网关？'),
        scrollable: true,
        content: const Text('手机和网页将断开连接。重新启动网关后，已配对的手机可以直接重连。'),
        actions: [
          TextButton(
            autofocus: true,
            onPressed: () => Navigator.pop(context, false),
            child: const Text('取消'),
          ),
          FilledButton(
            key: const ValueKey('confirm-stop-gateway-btn'),
            style: FilledButton.styleFrom(
                backgroundColor: DshColors.of(context).danger),
            onPressed: () => Navigator.pop(context, true),
            child: const Text('确认停止'),
          ),
        ],
      ),
    );
    if (confirmed != true ||
        !context.mounted ||
        !controller.isVisible ||
        !controller.gatewayOnline ||
        controller.gatewayActionBusy != null ||
        controller.snapshot?.gateway.startedAt != startedAt) {
      return;
    }
    await controller.stopGateway();
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final colors = DshColors.of(context);
    final hairline = DshSurfaces.of(context).card.hairline;
    final online = controller.gatewayOnline;
    final lanCount = gateway?.lanUrls.length ?? 0;
    final tsCount = gateway?.tailscaleUrls.length ?? 0;
    final connSummary = online
        ? gateway?.connections?.formatSummary(devicesCount) ?? '待核实'
        : '待核实';

    return GlassSurface(
      tier: GlassTier.card,
      borderRadius: AppShape.radiusXl,
      padding: const EdgeInsets.fromLTRB(22, 20, 22, 22),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Row(
            children: [
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text('网关状态',
                        style: theme.textTheme.titleSmall
                            ?.copyWith(fontWeight: FontWeight.w600)),
                    const SizedBox(height: 2),
                    Text(
                      online ? '关闭窗口后继续运行' : '启动后手机可重新连接',
                      style: theme.textTheme.bodySmall
                          ?.copyWith(color: colors.textTertiary),
                    ),
                  ],
                ),
              ),
              DecoratedBox(
                decoration: BoxDecoration(
                  color:
                      online ? colors.successContainer : colors.dangerContainer,
                  borderRadius: BorderRadius.circular(999),
                ),
                child: Padding(
                  padding:
                      const EdgeInsets.symmetric(horizontal: 9, vertical: 3.5),
                  child: Row(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      StatusDot(
                          color: online ? colors.success : colors.danger,
                          size: 6),
                      const SizedBox(width: 5),
                      Text(
                        online ? '运行中' : '已离线',
                        style: theme.textTheme.labelSmall?.copyWith(
                          color: online
                              ? colors.onSuccessContainer
                              : colors.onDangerContainer,
                          fontWeight: FontWeight.w600,
                        ),
                      ),
                    ],
                  ),
                ),
              ),
            ],
          ),
          const SizedBox(height: 16),
          _KvRow(
              label: '网关版本',
              value: sanitizePlainText(gateway?.version, '—'),
              mono: true),
          _KvRow(
              label: '局域网',
              value: !online
                  ? '不可用'
                  : lanCount > 0
                      ? '已就绪'
                      : '未检测到'),
          _KvRow(
              label: 'Tailscale',
              value: !online
                  ? '不可用'
                  : tsCount > 0
                      ? '已就绪'
                      : '未检测到'),
          _KvRow(
              label: '访问密码',
              value: gateway?.passwordConfigured == true ? '已配置' : '未配置'),
          _KvRow(label: '活跃连接', value: connSummary, mono: true),
          _KvRow(
              label: '启动时间',
              value: formatExactDateTime(gateway?.startedAt),
              mono: true),
          const SizedBox(height: 14),
          Row(
            children: [
              Expanded(
                child: OutlinedButton.icon(
                  key: const ValueKey('open-phone-preview-btn'),
                  onPressed: controller.openPhonePreview,
                  icon: const Icon(AppIcons.phone, size: 15),
                  label: const Text('手机预览'),
                ),
              ),
              const SizedBox(width: 8),
              Expanded(
                child: !online
                    ? FilledButton.tonalIcon(
                        key: const ValueKey('devices-start-gateway-btn'),
                        onPressed: controller.gatewayActionBusy == 'start'
                            ? null
                            : controller.startGateway,
                        icon: const Icon(AppIcons.start, size: 15),
                        label: Text(controller.gatewayActionBusy == 'start'
                            ? '启动中…'
                            : '启动网关'),
                      )
                    : OutlinedButton.icon(
                        key: const ValueKey('devices-stop-gateway-btn'),
                        onPressed: controller.gatewayActionBusy != null ||
                                controller.hostInfo.gatewayOwned == false
                            ? null
                            : () => _confirmStop(context),
                        icon:
                            Icon(AppIcons.stop, size: 15, color: colors.danger),
                        label: Text(
                          controller.gatewayActionBusy == 'stop'
                              ? '停止中…'
                              : controller.hostInfo.gatewayOwned == false
                                  ? '外部网关'
                                  : '停止网关',
                          style: TextStyle(color: colors.danger),
                        ),
                      ),
              ),
            ],
          ),
          Wrap(spacing: 6, children: [
            TextButton.icon(
                icon: const Icon(AppIcons.logs, size: 16),
                label: const Text('日志目录'),
                onPressed: controller.openLogsFolder),
            TextButton.icon(
                key: const ValueKey('open-manager-btn'),
                icon: const Icon(AppIcons.launch, size: 15),
                label: const Text('网页版管理'),
                onPressed: controller.openManager),
          ]),
          const SizedBox(height: 6),
          // Upstream-style calm security-boundary well (matches bottom well in DSH-Go-20-devices-1280-light.png).
          DecoratedBox(
            decoration: ShapeDecoration(
              color: desktopWell(context),
              shape: Squircle.border(AppShape.md,
                  side: BorderSide(color: hairline, width: 0.5)),
            ),
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: 11, vertical: 9),
              child: Row(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Padding(
                    padding: const EdgeInsets.only(top: 1.5),
                    child: Icon(AppIcons.shield,
                        size: 13.5, color: colors.textTertiary),
                  ),
                  const SizedBox(width: 7),
                  Expanded(
                    child: Text(
                      '配对码与访问密钥不会在此自动展示。网页版管理需要单独登录。',
                      style: theme.textTheme.bodySmall
                          ?.copyWith(color: colors.textTertiary, height: 1.45),
                    ),
                  ),
                ],
              ),
            ),
          ),
        ],
      ),
    );
  }
}

class _AppearanceCard extends StatelessWidget {
  const _AppearanceCard({required this.controller});

  final WorkbenchController controller;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final colors = DshColors.of(context);
    final dark = controller.themeMode == ThemeMode.dark;

    return GlassSurface(
      tier: GlassTier.card,
      borderRadius: AppShape.radiusXl,
      padding: const EdgeInsets.fromLTRB(22, 18, 22, 20),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text('浅色 / 深色与主题色',
              style: theme.textTheme.titleSmall
                  ?.copyWith(fontWeight: FontWeight.w600)),
          const SizedBox(height: 3),
          Text(
            '全部 6 套雾蓝玻璃配色均在 OKLCH 空间内等明度推导并通过对比度守卫。',
            style:
                theme.textTheme.bodySmall?.copyWith(color: colors.textTertiary),
          ),
          const SizedBox(height: 14),
          Wrap(
            spacing: 10,
            runSpacing: 10,
            crossAxisAlignment: WrapCrossAlignment.center,
            children: [
              ChoiceChip(
                key: const ValueKey('settings-theme-light'),
                label: const Text('浅色 · 晨雾'),
                selected: !dark,
                onSelected: (_) => controller.setThemeMode(ThemeMode.light),
              ),
              ChoiceChip(
                key: const ValueKey('settings-theme-dark'),
                label: const Text('深色 · 深海石板'),
                selected: dark,
                onSelected: (_) => controller.setThemeMode(ThemeMode.dark),
              ),
              const SizedBox(width: 6),
              for (final preset in AppAccent.presets)
                DesktopHover(
                  key: ValueKey('accent-chip-${preset.id}'),
                  onTap: () => controller.setAccent(preset),
                  selected: controller.accent == preset,
                  borderRadius: BorderRadius.circular(999),
                  rest: controller.accent == preset
                      ? sessionSelectionColor(context)
                      : desktopWell(context),
                  border: BorderSide(
                    color: controller.accent == preset
                        ? theme.colorScheme.primary.withValues(alpha: 0.45)
                        : DshSurfaces.of(context).card.hairline,
                    width: 0.5,
                  ),
                  child: Padding(
                    padding:
                        const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
                    child: Row(
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        DecoratedBox(
                          decoration: BoxDecoration(
                            color: preset.seedFor(theme.brightness),
                            shape: BoxShape.circle,
                          ),
                          child: const SizedBox.square(dimension: 11),
                        ),
                        const SizedBox(width: 6),
                        Text(preset.label, style: theme.textTheme.labelSmall),
                      ],
                    ),
                  ),
                ),
            ],
          ),
        ],
      ),
    );
  }
}

class _GatewayLogsCard extends StatelessWidget {
  const _GatewayLogsCard({required this.controller, required this.logs});

  final WorkbenchController controller;
  final WorkbenchLogs? logs;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final colors = DshColors.of(context);
    return GlassSurface(
      tier: GlassTier.card,
      borderRadius: AppShape.radiusXl,
      padding: const EdgeInsets.fromLTRB(22, 18, 22, 20),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Row(
            children: [
              const Icon(AppIcons.logs, size: 16),
              const SizedBox(width: 8),
              Expanded(
                child: Text('近期网关日志（已脱敏）',
                    style: theme.textTheme.titleSmall
                        ?.copyWith(fontWeight: FontWeight.w600)),
              ),
              OutlinedButton.icon(
                key: const ValueKey('refresh-logs-btn'),
                onPressed: controller.loadingLogs
                    ? null
                    : () => controller.refreshLogs(),
                icon: const Icon(AppIcons.refresh, size: 14),
                label: Text(controller.loadingLogs ? '读取中…' : '刷新日志'),
              ),
            ],
          ),
          const SizedBox(height: 12),
          DecoratedBox(
            decoration: BoxDecoration(
              color: colors.codeWellBg,
              borderRadius: AppShape.radiusSm,
              border: Border.all(color: colors.codeWellBorder, width: 0.5),
            ),
            child: ConstrainedBox(
              constraints: const BoxConstraints(minHeight: 84, maxHeight: 200),
              child: SingleChildScrollView(
                padding: const EdgeInsets.all(12),
                child: SelectableText(
                  key: const ValueKey('gateway-logs-viewer'),
                  logs?.error != null
                      ? sanitizePlainText(logs!.error)
                      : (logs != null && logs!.lines.isNotEmpty)
                          ? logs!.lines.map(sanitizePlainText).join('\n')
                          : (controller.loadingLogs
                              ? '正在加载脱敏日志…'
                              : '暂无可显示的近期日志。'),
                  style: AppType.mono(size: 11.5, color: colors.codeWellFg),
                ),
              ),
            ),
          ),
        ],
      ),
    );
  }
}

/// Required explicit AGPL-3.0 / Upstream & Source Attribution entry inside the Desktop UI!
class _OpenSourceAttributionCard extends StatelessWidget {
  const _OpenSourceAttributionCard({required this.controller});

  final WorkbenchController controller;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final colors = DshColors.of(context);

    return GlassSurface(
      key: const ValueKey('agpl-attribution-card'),
      tier: GlassTier.card,
      borderRadius: AppShape.radiusXl,
      padding: const EdgeInsets.fromLTRB(22, 18, 22, 20),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Icon(AppIcons.source, size: 17, color: theme.colorScheme.primary),
              const SizedBox(width: 8),
              Expanded(
                child: Text(
                  '开源许可与源码入口（AGPL-3.0 / Upstream & Source Attribution）',
                  style: theme.textTheme.titleSmall
                      ?.copyWith(fontWeight: FontWeight.w600),
                ),
              ),
            ],
          ),
          const SizedBox(height: 8),
          Text(
            '本桌面界面目录（desktop-ui/）直接复用并适配自开源项目 DSH Go（ccch1mneyyy/dsh-Go，提交 8d197d8a9f0f77bdcaf953cc5c05e514425a1032），'
            '遵循 GNU AGPL-3.0 协议发布，包含源自 PiPilot（Copyright © 2026 CikeSeven，MIT）的主题层与离线中文字体 Noto Sans SC（SIL OFL 1.1）。'
            '未带入上游品牌图标与吉祥物素材，也未引入上游远程网络、配对加密或安装器逻辑。AgentRelay 仓库其余部分保持原有 MIT 许可。',
            style: theme.textTheme.bodySmall
                ?.copyWith(color: colors.textTertiary, height: 1.55),
          ),
          const SizedBox(height: 12),
          Wrap(
            spacing: 8,
            runSpacing: 8,
            children: [
              OutlinedButton.icon(
                key: const ValueKey('open-upstream-dsh-btn'),
                onPressed: () => controller.openExternal(kUpstreamDshGoUrl),
                icon: const Icon(AppIcons.launch, size: 15),
                label: const Text('上游源码 (DSH Go · AGPL-3.0)'),
              ),
              OutlinedButton.icon(
                key: const ValueKey('open-agentrelay-source-btn'),
                onPressed: () => controller.openExternal(kAgentRelayRepoUrl),
                icon: const Icon(AppIcons.code, size: 15),
                label: const Text('AgentRelay 源码仓库'),
              ),
              TextButton.icon(
                key: const ValueKey('view-attribution-dialog-btn'),
                onPressed: () => _showAttributionDialog(context),
                icon: const Icon(AppIcons.info, size: 15),
                label: const Text('查看完整许可与复用清单'),
              ),
            ],
          ),
        ],
      ),
    );
  }

  void _showAttributionDialog(BuildContext context) {
    showDialog<void>(
      context: context,
      builder: (ctx) {
        final theme = Theme.of(ctx);
        return AlertDialog(
          key: const ValueKey('agpl-attribution-dialog'),
          title: const Text('开源许可与上游源码归属'),
          content: SizedBox(
            width: 480,
            child: SingleChildScrollView(
              child: SelectableText(
                '桌面界面模块（desktop-ui/）许可：GNU Affero General Public License v3.0 (AGPL-3.0)\n'
                '许可证全文：desktop-ui/LICENSE\n'
                '复用明细文档：desktop-ui/UPSTREAM-ATTRIBUTION.md\n\n'
                '上游来源：\n'
                '• DSH Go — https://github.com/ccch1mneyyy/dsh-Go\n'
                '  固定提交：8d197d8a9f0f77bdcaf953cc5c05e514425a1032\n'
                '  复用与适配文件：desktop_frame.dart、desktop_sidebar.dart、desktop_title_bar.dart、desktop_bits.dart、'
                'desktop_layout_state.dart、desktop_shortcuts.dart、devices_page.dart、right_click.dart、'
                'session_tile.dart、drawer_filter_bar.dart、chat_header.dart、user_bubble.dart、'
                'session_detail_page.dart、page_hero.dart、agents_page.dart、list_page_row.dart、page_frame.dart，'
                '以及主题系统 oklch.dart、palette.dart、accent.dart、surfaces.dart、semantic_colors.dart、'
                'shapes.dart、squircle.dart、motion.dart、typography.dart、backdrop.dart、glass.dart、app_theme.dart。\n\n'
                '• PiPilot（MIT，Copyright © 2026 CikeSeven）：上游主题层、用户气泡与抽屉色彩基础实现。\n'
                '• Noto Sans SC（SIL OFL 1.1，assets/fonts/OFL.txt）：离线中文可变字体。\n'
                '• Material Icons（Apache-2.0）：Flutter 内置离线界面图标。\n\n'
                '对应源码获取：\n'
                '• AgentRelay 仓库：$kAgentRelayRepoUrl\n'
                '• 未引入任何上游品牌商标、鲸鱼/宠物美术素材，也未引入上游远程连接、Noise 配对加密或安装器代码。\n'
                '• AgentRelay 仓库其余部分（gateway/、windows/、mobile/）保持原有 MIT 许可。',
                style: theme.textTheme.bodySmall?.copyWith(height: 1.55),
              ),
            ),
          ),
          actions: [
            FilledButton(
              onPressed: () => Navigator.of(ctx).pop(),
              child: const Text('关闭'),
            ),
          ],
        );
      },
    );
  }
}

class _KvRow extends StatelessWidget {
  const _KvRow({required this.label, required this.value, this.mono = false});

  final String label;
  final String value;
  final bool mono;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final colors = DshColors.of(context);
    return Padding(
      padding: const EdgeInsets.only(bottom: 7),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.baseline,
        textBaseline: TextBaseline.alphabetic,
        children: [
          SizedBox(
            width: 108,
            child: Text(label,
                style: theme.textTheme.bodySmall
                    ?.copyWith(color: colors.textTertiary)),
          ),
          Expanded(
            child: SelectableText(
              value,
              style: mono
                  ? AppType.mono(size: 12, color: theme.colorScheme.onSurface)
                  : theme.textTheme.bodySmall
                      ?.copyWith(color: theme.colorScheme.onSurface),
            ),
          ),
        ],
      ),
    );
  }
}
