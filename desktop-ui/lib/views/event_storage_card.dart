// Copyright 2026 AgentRelay contributors. Distributed under the desktop UI's AGPL-3.0 license.
import 'package:flutter/material.dart';

import '../bridge/workbench_bridge.dart';
import '../theme/theme.dart';

class EventStorageCard extends StatefulWidget {
  const EventStorageCard({super.key, required this.bridge});

  final WorkbenchBridge bridge;

  @override
  State<EventStorageCard> createState() => _EventStorageCardState();
}

class _EventStorageCardState extends State<EventStorageCard> {
  static const periods = [0, 1, 3, 7, 14, 30, 90];
  String? _path;
  String? _picked;
  String? _previous;
  String? _error;
  String? _notice;
  String? _summary;
  EventStorageAction? _busy;
  bool _demo = false;
  int _saved = 0;
  int _days = 0;

  bool get _changed => _saved != _days || _picked != null;
  bool get _locked => _busy != null;

  @override
  void initState() {
    super.initState();
    _request(EventStorageAction.status);
  }

  static String _period(int days) => days == 0
      ? '永久保留'
      : days == 1
          ? '24 小时'
          : '$days 天';
  static String _size(int bytes) {
    if (bytes >= 1073741824)
      return '${(bytes / 1073741824).toStringAsFixed(2)} GiB';
    if (bytes >= 1048576) return '${(bytes / 1048576).toStringAsFixed(1)} MiB';
    if (bytes >= 1024) return '${(bytes / 1024).toStringAsFixed(1)} KiB';
    return '$bytes B';
  }

  void _cleared() {
    _error = null;
    _notice = null;
    _summary = null;
  }

  Future<void> _request(EventStorageAction action) async {
    if (_locked) return;
    final bridge = widget.bridge;
    if (bridge is! EventStorageBridge) {
      _error = '请在 Windows 桌面工作台中管理事件记录。';
      return;
    }
    setState(() {
      _busy = action;
      _error = null;
      _notice = null;
    });
    try {
      final result = await (bridge as EventStorageBridge)
          .eventStorage(action, days: _days, picked: _picked != null);
      if (!mounted || result['cancelled'] == true) return;
      if (result['ok'] != true) {
        _error = result['error'] as String? ?? '无法读取事件设置。请检查本机连接后重试。';
        return;
      }
      switch (action) {
        case EventStorageAction.status:
        case EventStorageAction.save:
          final days = result['days'] as int?;
          final path = result['path'] as String?;
          if (path == null ||
              path.isEmpty ||
              days == null ||
              !periods.contains(days)) {
            _error = '需要支持事件设置的新版 Windows 网关。';
            return;
          }
          _path = path;
          _picked = null;
          _previous = result['previous'] as String?;
          _demo = result['sample'] == true;
          _days = _saved = days;
          _summary = null;
          if (action == EventStorageAction.save) {
            final skipped = result['skipped'] as int? ?? 0;
            _notice = _demo
                ? '已更新预览，本机设置未改变。'
                : skipped > 0
                    ? '设置已保存，跳过 $skipped 个无法清理的文件。'
                    : '事件记录设置已保存。';
          }
        case EventStorageAction.choose:
          final path = result['path'] as String?;
          if (path == null || path.isEmpty) return;
          _picked = _path?.toLowerCase() == path.toLowerCase() ? null : path;
          _summary = null;
        case EventStorageAction.inspect:
          final count = result['count'] as int;
          final total = _size(result['bytes'] as int);
          final expiring = result['expiring'] as int;
          final bytes = _size(result['expiringBytes'] as int);
          final location = _picked == null ? '当前目录' : '所选目录';
          final impact = _days == 0 ? '保留全部记录' : '将清理 $expiring 个文件，约 $bytes';
          _summary = '${location}共 $count 个文件，$total。$impact。';
      }
    } catch (_) {
      if (mounted) _error = '无法完成本次操作，请刷新设置后重试。';
    } finally {
      if (mounted) setState(() => _busy = null);
    }
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final colors = DshColors.of(context);
    final sub = theme.textTheme.bodySmall?.copyWith(color: colors.textTertiary);
    final current = _picked ?? _path;
    return GlassSurface(
      tier: GlassTier.card,
      borderRadius: AppShape.radiusXl,
      padding: const EdgeInsets.symmetric(horizontal: 21, vertical: 18),
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        Row(children: [
          Icon(Icons.storage_rounded,
              color: theme.colorScheme.primary, size: 19),
          const SizedBox(width: 9),
          Expanded(
              child: Text('Antigravity 事件记录',
                  style: theme.textTheme.titleSmall
                      ?.copyWith(fontWeight: FontWeight.w600))),
          if (_demo) Text('隔离预览', style: sub),
        ]),
        const SizedBox(height: 5),
        Text('只管理手机桥接产生的事件文件。会话、项目和配对信息不受影响。', style: sub),
        if (current != null) ...[
          const SizedBox(height: 15),
          Text(_picked == null ? '存储位置' : '新存储位置', style: sub),
          const SizedBox(height: 5),
          Row(children: [
            Expanded(
                child: SelectableText(current,
                    key: const ValueKey('storage-path'),
                    style: theme.textTheme.bodyMedium?.copyWith(height: 1.5))),
            const SizedBox(width: 10),
            OutlinedButton.icon(
              key: const ValueKey('storage-pick'),
              onPressed:
                  _locked ? null : () => _request(EventStorageAction.choose),
              icon: const Icon(Icons.folder_open_rounded, size: 16),
              label: const Text('更改位置'),
            ),
          ]),
          if (_picked != null) ...[
            const SizedBox(height: 7),
            Text('保存后，新事件写入所选目录。原有文件继续保留在 $_path，不参与新目录的清理。', style: sub),
          ] else if (_previous != null) ...[
            const SizedBox(height: 6),
            SelectableText('上次切换前的文件仍在 $_previous', style: sub),
          ],
          const SizedBox(height: 14),
          Text('保留时长', style: sub),
          const SizedBox(height: 7),
          Wrap(spacing: 7, runSpacing: 6, children: [
            for (final d in periods)
              ChoiceChip(
                key: ValueKey('storage-days-$d'),
                showCheckmark: false,
                selected: _days == d,
                label: Text(_period(d)),
                onSelected: _locked
                    ? null
                    : (_) => setState(() {
                          _days = d;
                          _cleared();
                        }),
              ),
          ]),
          const SizedBox(height: 8),
          Text(
              _days == 0 ? '不会自动删除事件文件。' : '按最后修改时间计算。保存时会再次确认清理数量，之后托盘每天检查一次。',
              style: sub),
          if (_demo) Text('这里使用示例数据，调整位置和时长只在本次预览中生效。', style: sub),
        ],
        if (_busy != null) ...[
          const SizedBox(height: 10),
          Row(children: [
            const SizedBox.square(
                dimension: 14,
                child: CircularProgressIndicator(strokeWidth: 2)),
            const SizedBox(width: 9),
            Expanded(
                child: Text(
                    switch (_busy) {
                      EventStorageAction.choose => '请选择本地文件夹…',
                      EventStorageAction.save => '正在检查目录并等待确认…',
                      EventStorageAction.inspect => '正在统计文件，记录较多时可能需要一些时间…',
                      _ => '正在读取事件设置…',
                    },
                    style: sub)),
          ]),
        ],
        if (_error != null || _notice != null || _summary != null) ...[
          const SizedBox(height: 9),
          Text(_error ?? _notice ?? _summary!,
              key: const ValueKey('storage-feedback'),
              style: theme.textTheme.bodyMedium?.copyWith(
                  color: _error == null
                      ? theme.colorScheme.primary
                      : theme.colorScheme.error)),
        ],
        const SizedBox(height: 12),
        Wrap(
            spacing: 10,
            runSpacing: 6,
            crossAxisAlignment: WrapCrossAlignment.center,
            children: [
              if (current != null) ...[
                FilledButton(
                  key: const ValueKey('storage-save'),
                  onPressed: _locked || !_changed
                      ? null
                      : () => _request(EventStorageAction.save),
                  child: const Text('保存设置'),
                ),
                OutlinedButton(
                  key: const ValueKey('storage-inspect'),
                  onPressed: _locked
                      ? null
                      : () => _request(EventStorageAction.inspect),
                  child: Text(_days == 0 ? '查看占用' : '预览清理'),
                ),
              ],
              if (_changed)
                TextButton(
                  key: const ValueKey('storage-cancel'),
                  onPressed: _locked
                      ? null
                      : () => setState(() {
                            _picked = null;
                            _days = _saved;
                            _cleared();
                          }),
                  child: const Text('取消修改'),
                )
              else
                TextButton.icon(
                  onPressed: _locked
                      ? null
                      : () => _request(EventStorageAction.status),
                  icon: const Icon(Icons.refresh, size: 16),
                  label: const Text('刷新设置'),
                ),
            ]),
      ]),
    );
  }
}
