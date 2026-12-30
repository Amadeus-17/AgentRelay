import 'package:flutter/material.dart';
import '../bridge/workbench_bridge.dart';
import '../state/workbench_controller.dart';
import '../theme/theme.dart';
import 'gateway_overview.dart';

class NetworkSettingsPage extends StatefulWidget {
  const NetworkSettingsPage({super.key, required this.controller});
  final WorkbenchController controller;
  @override
  State<NetworkSettingsPage> createState() => _NetworkSettingsState();
}

class _NetworkSettingsState extends State<NetworkSettingsPage> {
  Map<String, dynamic>? draft;
  bool busy = false;
  String? notice;
  bool warning = false;
  WorkbenchController get c => widget.controller;

  void edit(String key, Object value) {
    setState(() {
      final data = draft ??= Map.of(c.networkConfig!);
      data[key] = value;
      if (data['lanEnabled'] == false) data['discoveryEnabled'] = false;
      if (data['lanEnabled'] == false || data['tailscaleEnabled'] == false)
        data['preferred'] = 'auto';
      notice = null;
    });
  }

  void message(String value, {bool error = false}) {
    if (mounted)
      setState(() {
        notice = value;
        warning = error;
      });
  }

  Future<void> probe() async {
    setState(() {
      busy = true;
      notice = null;
    });
    try {
      final res = await c.manageNetwork(NetworkAction.probe);
      final d = res['diagnostics'];
      if (res['ok'] != true || d is! Map) {
        message(res['error']?.toString() ?? '检查未完成', error: true);
        return;
      }
      c.triggerSnapshotRefresh(immediate: true);
      String state(String k) => d[k] == true ? '已就绪' : '未就绪';
      message(
          '本机检测　局域网 ${state('lanReady')}　·　Tailscale ${state('tailscaleReady')}　·　自动发现 ${d['discoveryActive'] == true ? '已开启' : '未运行'}。手机端可达性需单独验证。');
    } finally {
      if (mounted) setState(() => busy = false);
    }
  }

  bool currentValue(String k) => c.networkConfig?[k] == true;
  Future<void> save() async {
    if (draft == null || busy) return;
    final data = {
      for (final key in [
        'revision',
        'lanEnabled',
        'tailscaleEnabled',
        'discoveryEnabled',
        'preferred'
      ])
        key: draft![key]
    };
    setState(() {
      busy = true;
      notice = null;
    });
    try {
      final check = await c.manageNetwork(NetworkAction.validate, data);
      if (!mounted) return;
      if (check['ok'] != true) {
        message(check['error']?.toString() ?? '检查失败，未修改。', error: true);
        return;
      }
      final onlyLocal =
          data['lanEnabled'] != true && data['tailscaleEnabled'] != true;
      final disabling =
          (currentValue('lanEnabled') && data['lanEnabled'] == false) ||
              (currentValue('tailscaleEnabled') &&
                  data['tailscaleEnabled'] == false);
      if (check['requiresConfirmation'] == true || onlyLocal || disabling) {
        final confirmed = await showDialog<bool>(
            context: context,
            builder: (ctx) => AlertDialog(
                    title: Text(onlyLocal ? '切换为仅本机访问？' : '关闭正在使用的入口？'),
                    content: Text(
                        '${onlyLocal ? '所有手机将无法访问本机网关。' : '受影响的在线设备约 ${check['affectedDevices'] ?? 0} 台。正在传输的文件和重连中的手机也可能受到影响。'}已配对设备的授权会保留。'),
                    actions: [
                      TextButton(
                          autofocus: true,
                          onPressed: () => Navigator.pop(ctx, false),
                          child: const Text('取消')),
                      FilledButton(
                          key: const ValueKey('confirm-network-apply'),
                          onPressed: () => Navigator.pop(ctx, true),
                          child: const Text('确认切换'))
                    ]));
        if (!mounted || confirmed != true) return;
        data['confirmDisconnect'] = true;
      }
      if (!c.isVisible || data['revision'] != c.networkConfig?['revision']) {
        message('配置已变化，请重新核对后保存。', error: true);
        return;
      }
      final res = await c.manageNetwork(NetworkAction.apply, data);
      if (!mounted) return;
      if (res['ok'] == true) {
        draft = null;
        message('设置已保存，手机将在下次连接时使用新的可用线路。');
      } else {
        message(res['error']?.toString() ?? '未收到网关确认，请刷新后核实。', error: true);
      }
    } finally {
      if (mounted) setState(() => busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final current = c.networkConfig;
    final settings = draft ?? current;
    final stale = draft != null && current?['revision'] != draft?['revision'];
    final can = c.canConfigureNetwork && !busy && !stale;
    final g = c.snapshot?.gateway,
        colors = DshColors.of(context),
        t = Theme.of(context);
    final lan = settings?['lanEnabled'] == true,
        ts = settings?['tailscaleEnabled'] == true;
    final pref = settings?['preferred']?.toString() ?? 'auto';
    Widget toggle(IconData icon, String title, String key, String info,
        {bool enabled = true}) {
      final active = settings?[key] == true;
      return Padding(
          padding: const EdgeInsets.symmetric(vertical: 11),
          child: Row(children: [
            Icon(icon, color: t.colorScheme.primary, size: 22),
            const SizedBox(width: 14),
            Expanded(
                child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                  Text(title,
                      style: t.textTheme.bodyLarge
                          ?.copyWith(fontWeight: FontWeight.w600)),
                  const SizedBox(height: 4),
                  Text(info,
                      style: t.textTheme.bodySmall
                          ?.copyWith(color: colors.textTertiary))
                ])),
            const SizedBox(width: 8),
            if (settings != null)
              Semantics(
                  label: title,
                  child: Switch(
                      value: active,
                      key: ValueKey('network-$key'),
                      onChanged: can && enabled ? (v) => edit(key, v) : null))
          ]));
    }

    String state(bool ready, String field) => !c.gatewayOnline
        ? '待核实'
        : current?[field] == false
            ? '已关闭'
            : ready
                ? '已就绪'
                : '未就绪';
    return GatewayPage(
        title: '网络与连接',
        subtitle: '入口决定手机能否访问，实际使用的线路在设备详情中显示。',
        action: OutlinedButton.icon(
            key: const ValueKey('network-probe'),
            onPressed: c.canConfigureNetwork && !busy ? probe : null,
            icon: const Icon(Icons.monitor_heart_outlined, size: 18),
            label: const Text('检测本机')),
        children: [
          if (!c.canConfigureNetwork)
            Padding(
                padding: const EdgeInsets.only(bottom: 16),
                child: Text(c.hostInfo.previewMode
                    ? '隔离预览中不更改本机网络。'
                    : '等待本机网关提供网络配置。')),
          GatewayPanel(title: '手机连接入口', children: [
            toggle(Icons.lan_outlined, '局域网直连', 'lanEnabled',
                '${state(g?.lanUrls.isNotEmpty == true, 'lanEnabled')}　·　同一可达网络内连接，无需额外软件'),
            toggle(Icons.radar_rounded, '局域网自动发现', 'discoveryEnabled',
                '让附近手机发现本机。关闭后仍可通过已知地址连接。',
                enabled: lan),
            const Divider(height: 10),
            toggle(Icons.hub_outlined, 'Tailscale', 'tailscaleEnabled',
                '${state(g?.tailscaleUrls.isNotEmpty == true, 'tailscaleEnabled')}　·　只控制本机网关入口，不会退出系统 VPN'),
          ]),
          const SizedBox(height: 16),
          GatewayPanel(title: '默认连接策略', children: [
            const SizedBox(height: 8),
            Wrap(spacing: 8, runSpacing: 8, children: [
              for (final pair in [
                ('auto', '智能选择'),
                ('lan', '局域网优先'),
                ('tailscale', 'Tailscale 优先')
              ])
                ChoiceChip(
                    label: Text(pair.$2),
                    selected: settings != null && pref == pair.$1,
                    onSelected: can && lan && ts
                        ? (_) => edit('preferred', pair.$1)
                        : null)
            ]),
            const SizedBox(height: 10),
            Text(
                !lan && !ts && settings != null
                    ? '保存后仅本机可访问。'
                    : '仅在手机跟随电脑设置时使用。优先线路不可用时会尝试其他已允许的入口。',
                style: t.textTheme.bodyMedium
                    ?.copyWith(color: colors.textTertiary)),
          ]),
          const SizedBox(height: 14),
          if (stale || notice != null)
            Padding(
                padding: const EdgeInsets.only(bottom: 14),
                child: Text(stale ? '配置已在别处更新，放弃本次编辑后再试。' : notice!,
                    style: t.textTheme.bodyMedium?.copyWith(
                        color: warning || stale
                            ? colors.warning
                            : colors.textTertiary))),
          Row(mainAxisAlignment: MainAxisAlignment.end, children: [
            TextButton(
                onPressed: draft != null && !busy
                    ? () => setState(() {
                          draft = null;
                          notice = null;
                        })
                    : null,
                child: const Text('放弃修改')),
            const SizedBox(width: 12),
            FilledButton(
                key: const ValueKey('network-save'),
                onPressed: can && draft != null ? save : null,
                child: Text(busy ? '正在检查…' : '保存设置'))
          ])
        ]);
  }
}
