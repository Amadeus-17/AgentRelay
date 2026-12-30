// Only the installed Windows host can request an offer. No QR codes in
// snapshots, URLs, shared state, logs, preferences or Flutter's image cache.
import 'dart:async';
import 'dart:convert';
import 'dart:ui' as ui;

import 'package:flutter/material.dart';

import '../bridge/workbench_bridge.dart';
import '../desktop/desktop_layout_state.dart';
import '../state/workbench_controller.dart';

Future<void> pairPhone(
    BuildContext context, WorkbenchController controller) async {
  final native = controller.bridge;
  if (native is! DesktopGatewayBridge ||
      controller.hostInfo.previewMode ||
      native.mode != 'webview2') {
    ScaffoldMessenger.of(context)
        .showSnackBar(const SnackBar(content: Text('请在正式的 Windows 工作台中配对手机。')));
    return;
  }
  await showDialog<void>(
    context: context,
    builder: (_) => _PairingDialog(controller, native as DesktopGatewayBridge),
  );
}

class _PairingDialog extends StatefulWidget {
  const _PairingDialog(this.controller, this.native);
  final WorkbenchController controller;
  final DesktopGatewayBridge native;

  @override
  State<_PairingDialog> createState() => _PairingDialogState();
}

class _PairingDialogState extends State<_PairingDialog> {
  Timer? _timer;
  ui.Image? _image;
  String? _id;
  DateTime? _expires;
  String? _note;
  bool _loading = false;
  bool _polling = false;
  bool _closed = false;
  bool _paired = false;
  int _generation = 0;
  int _ticks = 0;

  @override
  void initState() {
    super.initState();
    widget.controller.addListener(_onHostState);
    unawaited(_issue());
  }

  void _onHostState() {
    if (_closed) return;
    final c = widget.controller;
    if (!c.isVisible ||
        !c.gatewayOnline ||
        (c.section != DesktopSection.devices &&
            c.section != DesktopSection.gateway)) {
      _stop();
      if (mounted) {
        setState(() {
          _loading = false;
          _note = '配对已关闭，请重新生成二维码。';
        });
        WidgetsBinding.instance.addPostFrameCallback((_) {
          if (mounted && ModalRoute.of(context)?.isCurrent == true)
            Navigator.of(context).pop();
        });
      }
    }
  }

  Future<void> _cancel(DesktopGatewayBridge native, String id) async {
    try {
      await native.pairing(PairingAction.cancel, id: id);
    } catch (_) {/* Native host and gateway also enforce expiry. */}
  }

  void _forget({bool cancel = false}) {
    _timer?.cancel();
    _timer = null;
    _image?.dispose();
    _image = null;
    final old = _id;
    _id = null;
    _expires = null;
    _polling = false;
    if (cancel && old != null) unawaited(_cancel(widget.native, old));
  }

  void _stop() {
    if (_closed) return;
    _closed = true;
    _generation++;
    _forget(cancel: true);
  }

  @override
  void dispose() {
    widget.controller.removeListener(_onHostState);
    _stop();
    super.dispose();
  }

  bool _valid(int generation) =>
      mounted && !_closed && _generation == generation;

  Future<void> _issue() async {
    if (_loading || _closed) return;
    final n = ++_generation;
    final native = widget.native;
    _forget(cancel: true);
    setState(() {
      _loading = true;
      _note = null;
      _ticks = 0;
    });
    try {
      final res = await native.pairing(PairingAction.offer);
      final id = res['offerId'];
      if (!_valid(n)) {
        if (id is String) await _cancel(native, id);
        return;
      }
      if (res['ok'] != true) {
        _note = res['error'] as String? ?? '暂时无法生成配对码，请检查网关状态。';
        return;
      }
      final src = res['image'], expires = res['expiresAt'];
      const prefix = 'data:image/png;base64,';
      if (id is! String || id.isEmpty) throw const FormatException();
      _id = id;
      if (src is! String ||
          !src.startsWith(prefix) ||
          src.length > 350000 ||
          expires is! num) throw const FormatException();
      _expires = DateTime.fromMillisecondsSinceEpoch(expires.toInt());
      if (_expires!.isBefore(DateTime.now())) throw const FormatException();
      final codec = await ui
          .instantiateImageCodec(base64Decode(src.substring(prefix.length)));
      try {
        final frame = await codec.getNextFrame();
        if (!_valid(n)) {
          frame.image.dispose();
          return;
        }
        _image = frame.image;
      } finally {
        codec.dispose();
      }
      _timer = Timer.periodic(const Duration(seconds: 1), (_) {
        if (!_valid(n)) return;
        if (!_expires!.isAfter(DateTime.now())) {
          _finish('expired');
          return;
        }
        setState(() {
          _ticks++;
        });
        if (_ticks % 2 == 0 && !_polling) unawaited(_poll(n, id));
      });
    } catch (_) {
      if (_valid(n)) {
        _forget(cancel: true);
        _note = '配对码暂时不可用，请检查连接后重试。';
      }
    } finally {
      if (_valid(n)) setState(() => _loading = false);
    }
  }

  Future<void> _poll(int generation, String id) async {
    _polling = true;
    try {
      final res = await widget.native.pairing(PairingAction.status, id: id);
      if (!_valid(generation) || id != _id) return;
      final state = res['state'];
      if (res['ok'] != true || state is! String) throw const FormatException();
      if (state != 'active') _finish(state);
    } catch (_) {
      if (_valid(generation) && _id == id) _finish('unavailable');
    } finally {
      if (_valid(generation)) _polling = false;
    }
  }

  void _finish(String state) {
    ++_generation;
    _forget(cancel: state == 'unavailable');
    setState(() {
      _paired = state == 'paired';
      _note = switch (state) {
        'paired' => '配对成功',
        'expired' => '配对码已过期，请重新生成。',
        'replaced' => '已生成新的配对码，这一张已失效。',
        'cancelled' => '此配对码已取消。',
        _ => '无法核对配对结果。请刷新设备列表后再试。',
      };
    });
    widget.controller.triggerSnapshotRefresh(fresh: false, immediate: true);
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final left = (_expires?.difference(DateTime.now()).inMilliseconds ?? 0)
        .clamp(0, 600000);
    final seconds = (left / 1000).ceil();
    final time =
        '${(seconds ~/ 60).toString().padLeft(2, '0')}:${(seconds % 60).toString().padLeft(2, '0')}';
    return PopScope(
      onPopInvokedWithResult: (popped, result) {
        if (popped) _stop();
      },
      child: AlertDialog(
        insetPadding: const EdgeInsets.symmetric(horizontal: 20, vertical: 12),
        scrollable: true,
        title: const Text('配对手机'),
        content: SizedBox(
            width: 336,
            child: Column(mainAxisSize: MainAxisSize.min, children: [
              if (_loading) ...[
                const SizedBox(height: 30),
                const CircularProgressIndicator(),
                const SizedBox(height: 18),
                const Text('正在生成一次性配对码…')
              ] else if (_image != null) ...[
                const Text('在手机上打开 AgentRelay，选择扫码配对。'),
                const SizedBox(height: 16),
                Container(
                  key: const ValueKey('phone-qr'),
                  width: (MediaQuery.sizeOf(context).height - 310)
                      .clamp(160.0, 300.0),
                  padding: const EdgeInsets.all(6),
                  decoration: BoxDecoration(
                      color: Colors.white,
                      borderRadius: BorderRadius.circular(16)),
                  child: AspectRatio(
                      aspectRatio: 1,
                      child: Semantics(
                          label: '一次性配对二维码',
                          image: true,
                          child: RawImage(
                              image: _image,
                              fit: BoxFit.contain,
                              filterQuality: FilterQuality.none))),
                ),
                const SizedBox(height: 12),
                Text('剩余 $time  ·  仅可使用一次', style: theme.textTheme.titleSmall),
                const SizedBox(height: 6),
                Text('请勿转发。关闭或隐藏工作台会取消本次配对。',
                    style: theme.textTheme.bodySmall,
                    textAlign: TextAlign.center),
              ] else ...[
                Icon(
                    _paired
                        ? Icons.check_circle_outline_rounded
                        : Icons.info_outline_rounded,
                    color: theme.colorScheme.primary,
                    size: 40),
                const SizedBox(height: 12),
                Text(_note ?? '配对已结束',
                    textAlign: TextAlign.center,
                    style: theme.textTheme.titleMedium),
                if (_paired)
                  const Padding(
                      padding: EdgeInsets.only(top: 8),
                      child: Text('授权设备列表已请求刷新。')),
              ],
            ])),
        actions: [
          if (!_loading && !_paired)
            TextButton(
                onPressed: _issue,
                child: Text(_image == null ? '重新生成' : '换一张码')),
          FilledButton(
              onPressed: () {
                _stop();
                Navigator.pop(context);
              },
              child: Text(_paired ? '完成' : '关闭配对')),
        ],
      ),
    );
  }
}
