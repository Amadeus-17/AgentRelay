import 'package:flutter/material.dart';

import '../bridge/workbench_bridge.dart';
import '../models/workbench_models.dart';
import '../state/workbench_controller.dart';
import '../state/workbench_semantics.dart';
import '../theme/theme.dart';
import 'brand_mark.dart';
import 'pair_phone_dialog.dart';

class DeviceAccessList extends StatefulWidget {
  const DeviceAccessList(
      {super.key, required this.controller, required this.devices});
  final WorkbenchController controller;
  final List<WorkbenchDeviceSummary> devices;

  @override
  State<DeviceAccessList> createState() => _DeviceAccessListState();
}

class _DeviceAccessListState extends State<DeviceAccessList> {
  WorkbenchController get controller => widget.controller;
  String? _revoking;
  String? _notice;
  bool _failed = false;
  String? _expanded;
  final _aliases = <String, String>{};

  String _storageKey(WorkbenchDeviceSummary device) =>
      'ar_device_label_v1_${device.deviceKey ?? device.id}';
  String _name(WorkbenchDeviceSummary device) {
    final key = _storageKey(device);
    final alias = _aliases.putIfAbsent(
        key, () => controller.bridge.readLocalSetting(key).trim());
    return alias.isEmpty ? sanitizePlainText(device.name, '移动设备') : alias;
  }

  String _tag(WorkbenchDeviceSummary device) {
    final id = device.deviceKey ?? device.id;
    return id.substring(0, id.length.clamp(0, 6)).toUpperCase();
  }

  Future<void> _rename(WorkbenchDeviceSummary dev) async {
    final key = _storageKey(dev);
    final result = await showDialog<String>(
        context: context,
        builder: (context) =>
            _AliasEditor(current: _aliases[key] ?? '', fallback: dev.name));
    if (!mounted || result == null) return;
    controller.bridge.writeLocalSetting(key, result);
    final actual = controller.bridge.readLocalSetting(key).trim();
    setState(() {
      _aliases[key] = actual;
      _failed = actual != result;
      _notice = _failed
          ? '备注保存失败，请检查本地存储。'
          : result.isEmpty
              ? '已恢复原设备名。'
              : '已保存本机备注。';
    });
  }

  Future<void> _revoke(WorkbenchDeviceSummary dev) async {
    if (_revoking != null) return;
    final native = controller.bridge;
    if (native is! DesktopGatewayBridge ||
        controller.hostInfo.previewMode ||
        native.mode != 'webview2') {
      setState(() {
        _failed = true;
        _notice = '仅支持在正式 Windows 工作台中撤销授权。';
      });
      return;
    }
    final name = _name(dev);
    final agreed = await showDialog<bool>(
      context: context,
      builder: (context) => AlertDialog(
        title: const Text('撤销设备授权？'),
        scrollable: true,
        content:
            Text('「$name」 · ${_tag(dev)} 将立即断开，重新配对后才能再次访问。其他设备和电脑上的任务不受影响。'),
        actions: [
          TextButton(
              autofocus: true,
              onPressed: () => Navigator.pop(context, false),
              child: const Text('取消')),
          FilledButton(
              key: const ValueKey('confirm-device-revoke'),
              style: FilledButton.styleFrom(
                  backgroundColor: Theme.of(context).colorScheme.error),
              onPressed: () => Navigator.pop(context, true),
              child: const Text('确认撤销')),
        ],
      ),
    );
    if (!mounted || agreed != true || _revoking != null) return;
    final fresh = controller.snapshot?.devices
            .any((d) => d.id == dev.id && d.deviceKey == dev.deviceKey) ??
        false;
    if (!controller.isVisible || !controller.gatewayOnline || !fresh) {
      setState(() {
        _failed = true;
        _notice = '设备状态已变化，未撤销。请刷新后再试。';
      });
      return;
    }
    setState(() {
      _revoking = dev.id;
      _notice = null;
    });
    try {
      final res = await (native as DesktopGatewayBridge)
          .pairing(PairingAction.revoke, id: dev.id);
      if (!mounted) return;
      final ok = res['ok'] == true;
      if (ok) {
        _aliases.remove(_storageKey(dev));
        controller.bridge.writeLocalSetting(_storageKey(dev), '');
        _expanded = null;
      }
      _failed = !ok;
      _notice =
          ok ? '已撤销「$name」的访问权限。' : res['error'] as String? ?? '未能撤销，请刷新后检查。';
    } catch (_) {
      if (mounted) {
        _failed = true;
        _notice = '未收到网关确认，请刷新设备列表核对。';
      }
    } finally {
      if (mounted) {
        setState(() => _revoking = null);
        controller.triggerSnapshotRefresh(fresh: false, immediate: true);
      }
    }
  }

  Future<void> _changeAccess(WorkbenchDeviceSummary dev, String access) async {
    if (_revoking != null || dev.access == access) return;
    final action = switch (access) {
      'paused' => '暂停访问',
      'readonly' => '设为只读',
      _ => '恢复操作权限'
    };
    final agreed = await showDialog<bool>(
        context: context,
        builder: (ctx) => AlertDialog(
                title: Text('$action？'),
                content:
                    Text('设备「${_name(dev)}」 · ${_tag(dev)}\n${switch (access) {
                  'paused' => '这台设备将断开，之后可从本机恢复授权。',
                  'readonly' => '仅允许查看，无法发送消息、操作任务或提交审批。',
                  _ => '这台设备可按原有授权发送消息和操作任务。'
                }}'),
                actions: [
                  TextButton(
                      autofocus: true,
                      onPressed: () => Navigator.pop(ctx, false),
                      child: const Text('取消')),
                  FilledButton(
                      onPressed: () => Navigator.pop(ctx, true),
                      child: Text(action))
                ]));
    if (!mounted || agreed != true) return;
    if (!controller.canConfigureNetwork ||
        !widget.devices.any((e) =>
            e.id == dev.id &&
            e.deviceKey == dev.deviceKey &&
            e.access == dev.access)) {
      setState(() {
        _failed = true;
        _notice = '设备状态已变化，请刷新后再试。';
      });
      return;
    }
    setState(() {
      _revoking = dev.id;
      _notice = null;
    });
    final r = await controller
        .manageNetwork(NetworkAction.device, {'id': dev.id, 'access': access});
    if (!mounted) return;
    setState(() {
      _revoking = null;
      _failed = r['ok'] != true;
      _notice =
          _failed ? (r['error']?.toString() ?? '未确认授权结果，请刷新后核实。') : '设备权限已更新。';
    });
  }

  Widget _row(WorkbenchDeviceSummary dev) {
    final theme = Theme.of(context);
    final colors = DshColors.of(context);
    final sub = theme.textTheme.bodySmall?.copyWith(color: colors.textTertiary);
    final scheme = theme.colorScheme;
    final isWeb = dev.platform == '浏览器';
    final known = controller.gatewayOnline && dev.connectionKnown;
    final live = known && dev.connected;
    final label = _name(dev);
    final expanded = _expanded == dev.id;
    final state = <String>[
      if (dev.access == 'paused')
        '已暂停'
      else if (!known)
        '状态待核实'
      else if (live)
        '在线'
      else
        '离线',
      if ((dev.platform ?? '').isNotEmpty) dev.platform!,
      if (dev.access == 'readonly') '只读',
      if (live && dev.routeLabel.isNotEmpty) dev.routeLabel,
      if (known && !live && dev.lastSeenAt != null)
        '上次在线 ${formatRelativeTime(dev.lastSeenAt)}',
    ].join(' · ');
    return Padding(
        padding: const EdgeInsets.symmetric(vertical: 8),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Row(children: [
              Expanded(
                  child: InkWell(
                borderRadius: BorderRadius.circular(13),
                onTap: () =>
                    setState(() => _expanded = expanded ? null : dev.id),
                child: Padding(
                    padding: const EdgeInsets.symmetric(vertical: 9),
                    child: Row(children: [
                      Container(
                          width: 36,
                          height: 38,
                          alignment: Alignment.center,
                          decoration: BoxDecoration(
                              color: scheme.primary.withValues(alpha: .09),
                              borderRadius: BorderRadius.circular(11)),
                          child: Icon(
                              isWeb ? Icons.language_rounded : AppIcons.phone,
                              color: scheme.primary,
                              size: 20)),
                      const SizedBox(width: 11),
                      Expanded(
                          child: Column(
                              crossAxisAlignment: CrossAxisAlignment.start,
                              children: [
                            Text(label,
                                maxLines: 2,
                                overflow: TextOverflow.ellipsis,
                                style: theme.textTheme.bodyLarge
                                    ?.copyWith(fontWeight: FontWeight.w600)),
                            const SizedBox(height: 4),
                            Row(children: [
                              StatusDot(
                                  color: live
                                      ? colors.success
                                      : colors.textDisabled,
                                  size: 7),
                              const SizedBox(width: 6),
                              Expanded(child: Text(state, style: sub)),
                            ]),
                          ])),
                      Icon(expanded ? AppIcons.collapse : AppIcons.expand,
                          color: colors.textTertiary, size: 17),
                    ])),
              )),
              const SizedBox(width: 4),
              IconButton(
                  tooltip: '修改备注',
                  onPressed: () => _rename(dev),
                  icon: const Icon(Icons.edit_outlined, size: 17)),
              if (_revoking == dev.id)
                const Padding(
                    padding: EdgeInsets.all(10),
                    child: SizedBox.square(
                        dimension: 16,
                        child: CircularProgressIndicator(strokeWidth: 2)))
              else
                IconButton(
                    tooltip: '撤销授权',
                    onPressed: controller.gatewayOnline && _revoking == null
                        ? () => _revoke(dev)
                        : null,
                    icon: const Icon(Icons.link_off_rounded, size: 19)),
            ]),
            if (expanded)
              Container(
                  margin: const EdgeInsets.only(bottom: 6, top: 3),
                  padding: const EdgeInsets.all(13),
                  decoration: BoxDecoration(
                      color: scheme.onSurface.withValues(alpha: .04),
                      borderRadius: BorderRadius.circular(12)),
                  child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text('${dev.name}  ·  编号 ${_tag(dev)}',
                            style: theme.textTheme.bodyMedium),
                        const SizedBox(height: 6),
                        if (dev.access != null && !isWeb)
                          Padding(
                              padding: const EdgeInsets.symmetric(vertical: 8),
                              child: Wrap(spacing: 6, runSpacing: 6, children: [
                                for (final v in [
                                  ('full', '可操作'),
                                  ('readonly', '只读'),
                                  ('paused', '暂停')
                                ])
                                  ChoiceChip(
                                      label: Text(v.$2),
                                      selected: dev.access == v.$1,
                                      onSelected:
                                          controller.canConfigureNetwork &&
                                                  _revoking == null
                                              ? (_) => _changeAccess(dev, v.$1)
                                              : null)
                              ])),
                        if (dev.createdAt != null)
                          Text('授权时间　${formatExactDateTime(dev.createdAt)}',
                              style: sub),
                        if (dev.lastSeenAt != null)
                          Text('最近活动　${formatExactDateTime(dev.lastSeenAt)}',
                              style: sub),
                        if (dev.expiresAt != null)
                          Text('凭据到期　${formatExactDateTime(dev.expiresAt)}',
                              style: sub),
                      ])),
          ],
        ));
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context), colors = DshColors.of(context);
    final gw = controller.snapshot?.gateway;
    final sorted = [...widget.devices]..sort((a, b) {
        if (a.connected != b.connected) return a.connected ? -1 : 1;
        return (parseFlexibleDateTime(b.lastSeenAt)?.millisecondsSinceEpoch ??
                0)
            .compareTo(
                parseFlexibleDateTime(a.lastSeenAt)?.millisecondsSinceEpoch ??
                    0);
      });
    final online = controller.gatewayOnline;
    final first = gw != null && !gw.passwordConfigured;
    final String? issue = controller.hostInfo.previewMode
        ? '隔离预览不会生成配对码或修改真实授权。'
        : !online
            ? '网关已离线，启动后可配对。'
            : gw == null
                ? '正在检查手机连接入口…'
                : first
                    ? '首次使用时，请先设置 AgentRelay 访问密码。'
                    : (!gw.phoneLanReady && !gw.relayReady)
                        ? '没有可用的手机入口，请检查局域网、Tailscale 或自建中继。'
                        : null;
    final active = sorted.where((d) => d.connected && d.connectionKnown).length;
    return GlassSurface(
        tier: GlassTier.card,
        borderRadius: AppShape.radiusXl,
        padding: const EdgeInsets.fromLTRB(20, 17, 20, 16),
        child:
            Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
          Wrap(
              alignment: WrapAlignment.spaceBetween,
              crossAxisAlignment: WrapCrossAlignment.center,
              spacing: 10,
              runSpacing: 8,
              children: [
                Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                  Text('已授权设备',
                      style: theme.textTheme.titleMedium
                          ?.copyWith(fontWeight: FontWeight.w600)),
                  Text(
                      online
                          ? '共 ${sorted.length} 台 · $active 台在线'
                          : '共 ${sorted.length} 台 · 状态待核实',
                      style: theme.textTheme.bodySmall
                          ?.copyWith(color: colors.textTertiary)),
                ]),
                FilledButton.icon(
                    key: const ValueKey('pair-phone-btn'),
                    onPressed: issue == null
                        ? () => pairPhone(context, controller)
                        : null,
                    icon: const Icon(Icons.qr_code_2_rounded, size: 18),
                    label: const Text('配对手机')),
              ]),
          if (issue != null)
            Padding(
                padding: const EdgeInsets.only(top: 12),
                child: Text(issue, style: theme.textTheme.bodySmall)),
          if (first && online && !controller.hostInfo.previewMode)
            TextButton(
                onPressed: controller.openManager, child: const Text('设置访问密码')),
          const SizedBox(height: 14),
          Divider(
              height: 1,
              thickness: .7,
              color: theme.colorScheme.outlineVariant),
          if (sorted.isEmpty)
            Padding(
                padding: const EdgeInsets.symmetric(vertical: 25),
                child: Text(gw == null ? '等待设备列表…' : '暂无设备。配对后，可从手机访问本机助手。',
                    textAlign: TextAlign.center,
                    style: theme.textTheme.bodyMedium)),
          for (final dev in sorted) ...[
            _row(dev),
            if (dev != sorted.last)
              Divider(
                  height: 1,
                  thickness: .5,
                  color: theme.colorScheme.outlineVariant),
          ],
          if (_notice != null)
            Padding(
                padding: const EdgeInsets.only(bottom: 10),
                child: Text(_notice!,
                    style: theme.textTheme.bodySmall?.copyWith(
                        color: _failed
                            ? theme.colorScheme.error
                            : colors.success))),
          Divider(
              height: 1,
              thickness: .7,
              color: theme.colorScheme.outlineVariant),
          const SizedBox(height: 10),
          Wrap(
              spacing: 8,
              runSpacing: 4,
              crossAxisAlignment: WrapCrossAlignment.center,
              alignment: WrapAlignment.spaceBetween,
              children: [
                Text('点击设备查看授权与活动时间',
                    style: theme.textTheme.bodySmall
                        ?.copyWith(color: colors.textTertiary)),
                TextButton.icon(
                    icon: const Icon(AppIcons.refresh, size: 16),
                    label: const Text('刷新设备'),
                    onPressed: () => controller.triggerSnapshotRefresh(
                        fresh: true, immediate: true)),
              ]),
        ]));
  }
}

class _AliasEditor extends StatefulWidget {
  const _AliasEditor({required this.current, required this.fallback});
  final String current, fallback;
  @override
  State<_AliasEditor> createState() => _AliasEditorState();
}

class _AliasEditorState extends State<_AliasEditor> {
  late final name = TextEditingController(text: widget.current);
  @override
  void dispose() {
    name.dispose();
    super.dispose();
  }

  void _save() => Navigator.pop(context, name.text.trim());
  @override
  Widget build(BuildContext context) => AlertDialog(
        scrollable: true,
        title: const Text('修改备注'),
        content: SizedBox(
            width: 330,
            child: TextField(
                autofocus: true,
                controller: name,
                maxLength: 32,
                onSubmitted: (_) => _save(),
                decoration: InputDecoration(
                    labelText: '设备备注',
                    hintText: widget.fallback,
                    helperText: '仅本机可见，留空可恢复原名。'))),
        actions: [
          TextButton(
              onPressed: () => Navigator.pop(context), child: const Text('取消')),
          FilledButton(onPressed: _save, child: const Text('保存备注')),
        ],
      );
}
